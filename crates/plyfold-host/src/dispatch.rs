//! The commands the page calls, and the one way in to them: `dispatch`, and `stream` for those that report while they
//! run. A command is a plain function that takes the host and the arguments the page sends, and is listed once below.
//!
//! Being listed here lets this computer's own window call it. A linked computer gets no further than link_host.rs lists.

use std::pin::Pin;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde::de::{DeserializeOwned, Deserializer, Error as _, Visitor};
use serde_json::Value;
use tokio::sync::watch;

use crate::commands::{comparisons, git, github, local_files, plugins, profiles, projects, repos, sessions, settings, skills, workflows};
use crate::{Host, link, remote, shell, terminal};

/// What a command answers with, or sends while it runs
#[derive(Debug, PartialEq)]
pub enum Reply {
    /// As text: a transcript is not worth parsing on the way
    Json(String),
    Bytes(Vec<u8>),
}

trait IntoReply {
    fn into_reply(self) -> Result<Reply, String>;
}

impl IntoReply for Reply {
    fn into_reply(self) -> Result<Reply, String> {
        Ok(self)
    }
}

impl<T: Serialize> IntoReply for T {
    fn into_reply(self) -> Result<Reply, String> {
        serde_json::to_string(&self).map(Reply::Json).map_err(|e| e.to_string())
    }
}

type Answer = Result<Reply, Value>;

fn answer<T: IntoReply, E: Into<Value>>(result: Result<T, E>) -> Answer {
    result.map_err(Into::into)?.into_reply().map_err(Value::from)
}

/// Where a command sends what it has while it runs. False: nobody listens any more
#[derive(Clone)]
pub struct Sink(Arc<dyn Fn(Reply) -> bool + Send + Sync>);

impl Sink {
    pub fn new(send: impl Fn(Reply) -> bool + Send + Sync + 'static) -> Self {
        Self(Arc::new(send))
    }

    pub(crate) fn json<T: Serialize>(&self, value: &T) -> bool {
        serde_json::to_string(value).is_ok_and(|text| self.send(Reply::Json(text)))
    }

    pub(crate) fn bytes(&self, bytes: Vec<u8>) -> bool {
        self.send(Reply::Bytes(bytes))
    }

    pub(crate) fn send(&self, reply: Reply) -> bool {
        (self.0)(reply)
    }
}

/// The arguments of a call, by the names the page uses: `runGroup` for `run_group`
struct Args {
    cmd: &'static str,
    all: Value,
}

impl Args {
    fn take<T: DeserializeOwned>(&mut self, name: &str) -> Result<T, Value> {
        let key = camel_case(name);
        let cmd = self.cmd;
        match self.all.as_object_mut().and_then(|all| all.remove(&key)) {
            Some(value) => T::deserialize(value),
            None => T::deserialize(Missing { cmd, key: &key }),
        }
        .map_err(|e| format!("invalid args `{key}` for command `{cmd}`: {e}").into())
    }
}

fn camel_case(name: &str) -> String {
    let mut words = name.split('_');
    let mut out = words.next().unwrap_or_default().to_string();
    for word in words {
        let (first, rest) = word.split_at(word.len().min(1));
        out.push_str(&first.to_ascii_uppercase());
        out.push_str(rest);
    }
    out
}

/// An argument the page left out: None where that is allowed
struct Missing<'a> {
    cmd: &'a str,
    key: &'a str,
}

impl<'de> Deserializer<'de> for Missing<'_> {
    type Error = serde_json::Error;

    fn deserialize_any<V: Visitor<'de>>(self, _: V) -> Result<V::Value, Self::Error> {
        Err(Self::Error::custom(format!("command {} missing required key {}", self.cmd, self.key)))
    }

    fn deserialize_option<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
        visitor.visit_none()
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string bytes byte_buf unit unit_struct
        newtype_struct seq tuple tuple_struct map struct enum identifier ignored_any
    }
}

/// The `sync` commands take turns, in the order they were called, and an `async` one starts after those called before it:
/// the page may save something twice in a row, or save and then ask, without waiting for the answer
#[derive(Default)]
pub(crate) struct Line(Mutex<Option<watch::Receiver<()>>>);

/// The end of the line as it was. Its sender goes away once that command is done
type Before = Option<watch::Receiver<()>>;

impl Line {
    fn end(&self) -> Before {
        self.0.lock().unwrap().clone()
    }

    fn join(&self) -> (Before, watch::Sender<()>) {
        let (turn, done) = watch::channel(());
        (self.0.lock().unwrap().replace(done), turn)
    }
}

async fn wait(before: Before) {
    if let Some(mut before) = before {
        while before.changed().await.is_ok() {}
    }
}

type Work = Pin<Box<dyn Future<Output = Answer> + Send>>;

macro_rules! commands {
    ($($kind:ident $module:ident::$name:ident($($arg:ident),*);)*) => {
        /// Every command `dispatch` runs
        pub const COMMANDS: &[&str] = &[$(stringify!($name)),*];

        fn find(host: Arc<Host>, cmd: &str, args: Value) -> Option<Work> {
            Some(match cmd {
                $(stringify!($name) => commands!(@$kind host, args, $module::$name($($arg),*)),)*
                _ => return None,
            })
        }
    };
    (@async $host:ident, $args:ident, $module:ident::$name:ident($($arg:ident),*)) => {{
        let before = $host.line.end();
        Box::pin(async move {
            wait(before).await;
            let mut _args = Args { cmd: stringify!($name), all: $args };
            $(let $arg = _args.take(stringify!($arg))?;)*
            answer($module::$name(&$host $(, $arg)*).await)
        })
    }};
    // Most read or write a file or the database
    (@sync $host:ident, $args:ident, $module:ident::$name:ident($($arg:ident),*)) => {{
        let (before, turn) = $host.line.join();
        Box::pin(async move {
            wait(before).await;
            let work = move || {
                let _turn = turn;
                let mut _args = Args { cmd: stringify!($name), all: $args };
                $(let $arg = _args.take(stringify!($arg))?;)*
                answer($module::$name(&$host $(, $arg)*))
            };
            tokio::task::spawn_blocking(work).await.unwrap_or_else(|_| Err(NO_ANSWER.into()))
        })
    }};
}

macro_rules! streams {
    ($($module:ident::$name:ident($($arg:ident),*);)*) => {
        /// Every command `stream` runs
        pub const STREAMS: &[&str] = &[$(stringify!($name)),*];

        fn find_stream(host: Arc<Host>, cmd: &str, args: Value, sink: Sink) -> Option<Work> {
            let before = host.line.end();
            Some(match cmd {
                $(stringify!($name) => Box::pin(async move {
                    wait(before).await;
                    let mut args = Args { cmd: stringify!($name), all: args };
                    $(let $arg = args.take(stringify!($arg))?;)*
                    answer($module::$name(&host, $($arg,)* sink).await)
                }),)*
                _ => return None,
            })
        }
    };
}

commands! {
    async sessions::list_sessions();
    async sessions::usage_summary(days, since);
    async sessions::session_history(id, from, whole);
    async sessions::prompt_image(event, index);
    async sessions::transcript_pages(id, format, from);
    async sessions::save_transcript_pages(id, format, upto, pages);
    async sessions::reopen_session(id);
    async sessions::suspend_session(id);
    async sessions::resume_session(id);
    async sessions::restart_session(id);
    async sessions::reset_context(id, handoff);
    async sessions::write_handoff(id);
    async sessions::change_folder(id, path);
    async sessions::fork_session(id, new_worktree);
    async sessions::rewind_session(id, turns, tree, files);
    async sessions::fork_session_at(id, turns, tree, profile);
    async sessions::open_side_chat(id);
    sync sessions::scheduled_resumes();
    async sessions::resume_now(id);
    sync sessions::cancel_resume(id);
    async sessions::hand_over(id, profile);
    async sessions::set_reviewer(id, profile);
    async sessions::review_now(id);
    async sessions::close_side_chat(id);
    async sessions::list_cli_sessions(profile, repo);
    async sessions::close_session(id);
    async sessions::trash_session(id);
    sync sessions::set_run_group(id, group);
    async sessions::arrange_session(id, pinned, sort_rank);
    async sessions::restore_session(id);
    async sessions::empty_trash(remove_worktree);
    async sessions::delete_session(id, remove_worktree);
    async sessions::uncommitted_files(ids);
    async sessions::unmerged_commits(ids);
    async sessions::worktree_sizes(ids);
    async sessions::prompt(id, text, attachments, sender);
    async sessions::steer_prompt(id, text, attachments);
    sync sessions::prepare_session_message(from, to, text);
    async sessions::prepare_profile_task(from, profiles, text);
    sync sessions::waiting_mail();
    async sessions::send_mail_now(session, mail);
    sync sessions::drop_mail(session, mail);
    async sessions::cancel(id);
    async sessions::cancel_subagent(id, subagent_id);
    async sessions::background_command(id, tool_call_id);
    async sessions::answer_form(id, form_id, answer);
    async sessions::respond_permission(id, permission_id, option_id);
    async sessions::set_by_category(id, category, value);
    sync sessions::get_approval_mode(id);
    async sessions::set_approval_mode(id, mode);
    sync sessions::session_info(id);
    sync sessions::rename_session(id, title);

    async comparisons::compare_verdict(group, profile, instruction, facts);
    async comparisons::compare_summary(group, profile, instruction);
    async comparisons::comparison_selection(id);
    async comparisons::combine_comparison(base, source, source_tree, picks);
    async comparisons::compare_candidates(base, source);
    async comparisons::preview_combine(base, source, source_tree, picks);
    async comparisons::comparison_review(id, profile);
    async comparisons::candidate_evidence(id);
    async comparisons::comparison_revision(id);
    async comparisons::check_report(session, command, exit_code, output);
    async comparisons::save_candidate_checks(id, checks);
    async comparisons::record_comparison(record);
    async comparisons::comparison_history(filter);
    sync comparisons::set_comparison_reason(run_group, reason);
    sync comparisons::delete_comparison(run_group);

    async workflows::workflows(session);
    async workflows::ultra_runs();
    async workflows::rename_workflow(id, title);
    sync workflows::workflow_script(id);
    async workflows::workflow_activity(id);
    async workflows::request_ultra_workflow(session, request, attachments);
    async workflows::approve_workflow(id, access);
    async workflows::deny_workflow(id);
    async workflows::answer_workflow(id, answer);
    async workflows::continue_ultra_workflow(id, prompt, attachments);
    async workflows::stop_workflow(id);

    async git::session_diff(id, scope, options, generation);
    async git::session_diff_stats(id, working_only, generation);
    async git::candidate_diff_snapshot(id, generation);
    async git::diff_branches(id);
    async git::rename_branch(id, name);
    async git::start_branches(path, fetch);
    async git::untrusted_repo(path);
    async git::trust_repo(path);
    async git::worktree_status(id);
    async git::commit_session(id, message, paths);
    async git::merge_session(id, comparison);
    async git::git_info(id, original, generation);
    async git::git_history(id);
    async git::git_checkout(id, target);
    async git::git_fetch(id);
    async git::git_push(id);
    async git::git_pull(id);
    async git::git_sync(id);
    async git::git_abort(id);
    async git::commit_message(id);
    async git::pull_request(id);
    async git::check_log(id, pr, job);
    async git::pr_feedback(id, pr);
    async git::set_pull_request(id, reference);
    async git::create_pr(id, title, body);
    async git::gh_status(id);
    async git::discard_session_changes(id);
    async git::folder_is_git(path);
    async git::init_git(path);

    async github::github_link(link, folder);
    async github::github_item(link);
    async github::github_repos();
    async github::github_repo_of(path);
    async github::github_list(repo, kind, query);
    async github::github_clone(id, link);
    sync github::github_cancel_clone(id);
    async github::github_start(path, link, head);

    async projects::create_project(name, parent);

    async repos::list_repos();
    sync repos::rename_repo(path, name);
    sync repos::save_repo_settings(path, settings);
    sync repos::list_tasks();
    sync repos::save_tasks(tasks);
    async repos::repo_file_config(path);
    sync repos::answer_setup(id, allow);
    sync repos::rerun_setup(id);
    sync repos::setup_progress(id);

    async local_files::read_image(path);
    async local_files::read_text_file(path);
    async local_files::file_hash(path);
    async local_files::write_text_file(session_id, path, text, expected_hash);
    async local_files::read_file_bytes(path, max);
    async local_files::search_contents(id, root, query, regex, case_sensitive);
    async local_files::search_files(root, query, exact);
    async skills::list_skills(root, agent);
    async local_files::list_dir(root, rel);
    async local_files::file_states(root);
    async local_files::file_patch(root, rel);
    async local_files::complete_dirs(input);

    sync profiles::list_profiles();
    async profiles::registry_agents();
    async profiles::add_registry_agent(id);
    sync profiles::remove_registry_agent(id);
    async profiles::agents();
    async profiles::update_agent(id);
    sync profiles::reset_agent(id);
    sync profiles::save_agent(id, launch);
    async profiles::profile_quota(profile);
    async profiles::profile_detail(name);
    async profiles::save_profile(form, original);
    sync profiles::save_daily_limit(name, limit);
    async profiles::shared_mcp();
    async profiles::save_shared_mcp(servers);
    async profiles::set_profile_key(name, value);
    async profiles::delete_profile(name);
    async profiles::profile_options(name);
    async profiles::check_profile(name);
    async profiles::profile_models(name);
    sync profiles::set_profile_model(name, model);

    async plugins::list_plugins(repos);
    async plugins::approve_plugin(repo, id, hash);
    async plugins::set_plugin_hooks(dir, enabled);
    async plugins::set_plugin_secret(dir, repo, name, value);
    async plugins::plugin_secrets_set(dir, names);
    async plugins::plugin_commands(id);
    async plugins::expand_plugin_command(id, name, args);
    async plugins::list_providers();
    async plugins::provider_models(provider, key, profile);
    async plugins::endpoint_models(agent, base_url, key, profile);
    async plugins::preview_plugin_package(path);
    async plugins::install_plugin_package(token, id);
    sync plugins::discard_plugin_package(token);
    async plugins::registry_plugins();
    async plugins::preview_registry_plugin(id);
    async plugins::remove_plugin(dir);
    async plugins::branch_status(id, fresh);
    async plugins::source_items(dir, repo, source, query);
    async plugins::has_context_breakdown(session);
    async plugins::context_breakdown(session);

    sync settings::get_settings();
    sync settings::app_info();
    sync settings::save_settings(settings);

    async terminal::write_terminal(terminal, data);
    async terminal::resize_terminal(terminal, rows, cols);
    async terminal::stop_terminal(terminal);

    async shell::stop_shell(run);

    async remote::remote_status();
    sync remote::remote_pair();
    async remote::remote_unpair(id);
    sync remote::remote_waiting();
    sync remote::remote_rename(id, name);
    sync remote::remote_set_access(id, access);

    sync link::link_list();
    async link::link_found();
    async link::link_add(address, code);
    async link::link_state(id);
    async link::link_remove(id);
    async link::link_invoke(pc, cmd, args);
    sync link::link_follow();
}

streams! {
    sessions::start_session(profile, repo, title, worktree, branch);
    sessions::start_chat(profile, title);
    sessions::adopt_cli_session(profile, repo, acp_session_id, title, worktree);
    terminal::start_terminal(session, rows, cols);
    shell::start_shell(session, command);
    link::link_stream(pc, cmd, args);
}

const NO_ANSWER: &str = "The command did not answer";

/// Run a command. It has its place in the line from this call on, and runs to its end even if nobody waits for the answer
pub fn dispatch(host: &Arc<Host>, cmd: &str, args: Value) -> impl Future<Output = Answer> + Send + use<> {
    run(host, cmd, find(host.clone(), cmd, args))
}

/// The same for a command that reports to `sink` while it runs, and maybe after it answered
pub fn stream(host: &Arc<Host>, cmd: &str, args: Value, sink: Sink) -> impl Future<Output = Answer> + Send + use<> {
    run(host, cmd, find_stream(host.clone(), cmd, args, sink))
}

fn run(host: &Host, cmd: &str, work: Option<Work>) -> impl Future<Output = Answer> + Send + use<> {
    let task = work.map(|work| host.runtime.spawn(work)).ok_or_else(|| Value::from(format!("Command {cmd} not found")));
    async move { task?.await.unwrap_or_else(|_| Err(NO_ANSWER.into())) }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;
    use tokio::sync::mpsc;

    use super::*;
    use crate::host::empty;

    fn json_of(answer: Answer) -> Value {
        match answer {
            Ok(Reply::Json(text)) => serde_json::from_str(&text).unwrap(),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_command_is_listed_once() {
        let mut names: Vec<&str> = COMMANDS.iter().chain(STREAMS).copied().collect();
        let all = names.len();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), all);
    }

    #[test]
    fn arguments_go_by_the_names_the_page_uses() {
        for (name, key) in [("id", "id"), ("run_group", "runGroup"), ("acp_session_id", "acpSessionId")] {
            assert_eq!(camel_case(name), key);
        }
    }

    #[tokio::test]
    async fn takes_camel_case_names_only() {
        let (host, _dir) = empty().await;
        assert_eq!(dispatch(&host, "delete_comparison", json!({ "runGroup": "g" })).await, Ok(Reply::Json("null".into())));
        assert_eq!(
            dispatch(&host, "delete_comparison", json!({ "run_group": "g" })).await,
            Err("invalid args `runGroup` for command `delete_comparison`: command delete_comparison missing required key runGroup".into())
        );
    }

    #[tokio::test]
    async fn an_optional_argument_may_be_left_out() {
        let (host, _dir) = empty().await;
        for args in [json!({}), Value::Null, json!({ "days": null }), json!({ "days": 7 }), json!({ "days": 7, "unknown": 1 })] {
            assert_eq!(json_of(dispatch(&host, "usage_summary", args).await), json!([]));
        }
        let error = dispatch(&host, "usage_summary", json!({ "days": "x" })).await.unwrap_err();
        assert!(error.as_str().unwrap().starts_with("invalid args `days` for command `usage_summary`: "), "{error}");
    }

    #[tokio::test]
    async fn a_file_is_answered_as_bytes() {
        let (host, dir) = empty().await;
        let path = dir.path().join("a.bin");
        std::fs::write(&path, [0u8, 255, 1]).unwrap();
        assert_eq!(dispatch(&host, "read_file_bytes", json!({ "path": path, "max": 3 })).await, Ok(Reply::Bytes(vec![0, 255, 1])));
        // What goes wrong is a string, for the page to show
        assert!(dispatch(&host, "read_file_bytes", json!({ "path": path, "max": 2 })).await.unwrap_err().is_string());
    }

    #[tokio::test]
    async fn an_unknown_command_is_refused() {
        let (host, _dir) = empty().await;
        assert_eq!(dispatch(&host, "nothing", json!({})).await, Err("Command nothing not found".into()));
        // Each way in runs its own commands only
        assert_eq!(dispatch(&host, "start_shell", json!({})).await, Err("Command start_shell not found".into()));
        let quiet = Sink::new(|_| true);
        assert_eq!(stream(&host, "list_sessions", json!({}), quiet).await, Err("Command list_sessions not found".into()));
    }

    #[tokio::test]
    async fn calls_made_in_a_row_take_effect_in_that_order() {
        let (host, _dir) = empty().await;
        let task = |title: String| json!({ "id": "t", "profile": "p", "repo": "/r", "worktree": false, "prompt": "x", "title": title, "created_at": 1 });
        // None is waited for before the next is made
        let saves: Vec<_> = (0..20).map(|n| dispatch(&host, "save_tasks", json!({ "tasks": [task(n.to_string())] }))).collect();
        let read = dispatch(&host, "list_tasks", json!({}));
        assert_eq!(json_of(read.await), json!([task("19".into())]));
        for save in saves {
            assert_eq!(save.await, Ok(Reply::Json("null".into())));
        }
    }

    #[tokio::test]
    async fn an_async_command_starts_after_those_called_before_it() {
        let line = Line::default();
        let (first, turn) = line.join();
        assert!(first.is_none());
        let after = tokio::spawn(wait(line.end()));
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!after.is_finished());
        drop(turn);
        after.await.unwrap();
    }

    #[tokio::test]
    async fn every_command_that_reports_is_found_and_reads_its_arguments() {
        let (host, _dir) = empty().await;
        for cmd in STREAMS {
            let error = stream(&host, cmd, json!({}), Sink::new(|_| true)).await.unwrap_err();
            assert!(error.as_str().unwrap().contains(&format!("command {cmd} missing required key")), "{error}");
        }
    }

    #[tokio::test]
    async fn a_shell_reports_while_it_runs_and_answers_with_its_number() {
        let (host, dir) = empty().await;
        let new = plyfold_store::NewSession { title: "t".into(), profile: "p".into(), repo_path: Some(dir.path().display().to_string()), ..Default::default() };
        let session = host.engine.store().create_session(new).unwrap().id;
        let (tx, mut rx) = mpsc::unbounded_channel();
        let sink = Sink::new(move |reply| tx.send(reply).is_ok());
        assert!(json_of(stream(&host, "start_shell", json!({ "session": session, "command": "echo hello" }), sink).await).is_u64());
        let mut said = String::new();
        let end = loop {
            let next = tokio::time::timeout(Duration::from_secs(30), rx.recv()).await.unwrap().unwrap();
            let event = json_of(Ok(next));
            match event["data"].as_str() {
                Some(text) => said.push_str(text),
                None => break event,
            }
        };
        assert_eq!((said.trim(), &end["code"]), ("hello", &json!(0)));
    }
}
