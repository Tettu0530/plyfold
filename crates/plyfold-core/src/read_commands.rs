//! Whether a shell command only reads, and only where a session may read. Agents look around with commands (`git
//! ls-files | head`, `sed -n 1,80p a.rs`) even when they were asked only to read, and nobody is asked about a delegated
//! session's requests, so declining every command got in their way.
//!
//! The command is parsed, not searched for bad words: it passes only when every program in it is one listed here, with
//! options listed here, and every path it names is inside the folders. Whatever this does not understand does not pass.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

/// More matches of a pattern, or more loop values, than are worth checking one by one
const MAX_MATCHES: usize = 4000;
/// More entries than are worth walking to see that no link leaves the folder
const MAX_WALK: usize = 20_000;

/// One character of a word (and whether it was quoted), or a variable in it
#[derive(Clone, Debug)]
enum Ch {
    C(char, bool),
    V(String),
}

#[derive(Clone, Debug)]
enum Token {
    Word(Vec<Ch>),
    /// `;` (or a new line), `&&`, `||`, `|`, `(`, `)`
    Op(&'static str),
    /// `<`: the word after it is read
    ReadFrom,
}

/// A word with its variables filled in: one text for each value they can have
#[derive(Clone, Debug)]
struct Word {
    texts: Vec<String>,
    glob: bool,
}

impl Word {
    /// The text, when it is the same whatever the variables are
    fn fixed(&self) -> Option<&str> {
        match self.texts.as_slice() {
            [one] => Some(one),
            _ => None,
        }
    }
}

struct Reader<'a> {
    roots: &'a [PathBuf],
    /// Every folder the command can be in at this point
    cwds: Vec<PathBuf>,
    vars: HashMap<String, Vec<String>>,
    tokens: Vec<Token>,
    at: usize,
    /// Inside a loop, a condition or a subshell
    depth: usize,
}

/// The folders the command can end in when it only reads inside `roots`; None when that is not certain. It starts in any
/// of `cwds`
pub(crate) fn only_reads(command: &str, cwds: &[PathBuf], roots: &[PathBuf]) -> Option<Vec<PathBuf>> {
    if cwds.is_empty() || command.len() > 20_000 {
        return None;
    }
    let mut r = Reader { roots, cwds: cwds.to_vec(), vars: HashMap::new(), tokens: tokens(command)?, at: 0, depth: 0 };
    r.list(&[])?;
    (r.at == r.tokens.len()).then_some(r.cwds)
}

fn is_name(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn tokens(src: &str) -> Option<Vec<Token>> {
    let s: Vec<char> = src.chars().collect();
    let mut out = Vec::new();
    let mut word: Option<Vec<Ch>> = None;
    let mut i = 0;
    let next = |i: usize| s.get(i).copied();
    // `$name` or `${name}` at i, and where it ends. Anything else a `$` can start is not understood
    let variable = |i: usize| -> Option<(String, usize)> {
        if next(i + 1) == Some('?') {
            return Some(("?".into(), i + 2));
        }
        let braced = next(i + 1) == Some('{');
        let from = if braced { i + 2 } else { i + 1 };
        let len = s[from.min(s.len())..].iter().take_while(|c| is_name(**c)).count();
        if len == 0 || s[from].is_ascii_digit() {
            return None;
        }
        let end = from + len;
        if braced {
            (next(end) == Some('}')).then_some(())?;
        } else if next(end) == Some('[') || (next(end) == Some(':') && next(end + 1).is_some_and(|c| c.is_ascii_alphanumeric())) {
            // zsh reads these as part of the variable
            return None;
        }
        Some((s[from..end].iter().collect(), if braced { end + 1 } else { end }))
    };
    while i < s.len() {
        let c = s[i];
        match c {
            ' ' | '\t' => out.extend(word.take().map(Token::Word)),
            '\n' | ';' => {
                out.extend(word.take().map(Token::Word));
                if next(i + 1) == Some(';') {
                    return None;
                }
                out.push(Token::Op(";"));
            }
            '#' if word.is_none() => {
                while next(i + 1).is_some_and(|c| c != '\n') {
                    i += 1;
                }
            }
            '&' => {
                // `&>/dev/null`; a lone `&` starts something in the background
                if next(i + 1) == Some('>') {
                    out.extend(word.take().map(Token::Word));
                    i = to_nowhere(&s, i + 1)?;
                    continue;
                }
                (next(i + 1) == Some('&')).then_some(())?;
                out.extend(word.take().map(Token::Word));
                out.push(Token::Op("&&"));
                i += 1;
            }
            '|' => {
                out.extend(word.take().map(Token::Word));
                match next(i + 1) {
                    Some('|') => {
                        out.push(Token::Op("||"));
                        i += 1;
                    }
                    Some('&') => return None,
                    _ => out.push(Token::Op("|")),
                }
            }
            '(' => {
                // Only a subshell: in a word it is a function, an array or a zsh pattern that can run code
                word.is_none().then_some(())?;
                out.push(Token::Op("("));
            }
            ')' => {
                out.extend(word.take().map(Token::Word));
                out.push(Token::Op(")"));
            }
            '>' => {
                // `2>` belongs to the redirection, `a2>` does not
                match word.as_deref() {
                    None => {}
                    Some([Ch::C('1' | '2', false)]) => word = None,
                    Some(_) => out.extend(word.take().map(Token::Word)),
                }
                i = to_nowhere(&s, i)?;
                continue;
            }
            '<' => {
                (word.is_none() && !matches!(next(i + 1), Some('<' | '(' | '&' | '>'))).then_some(())?;
                out.push(Token::ReadFrom);
            }
            '\'' => {
                let w = word.get_or_insert_default();
                i += 1;
                while next(i)? != '\'' {
                    w.push(Ch::C(s[i], true));
                    i += 1;
                }
            }
            '"' => {
                let w = word.get_or_insert_default();
                i += 1;
                loop {
                    match next(i)? {
                        '"' => break,
                        '`' => return None,
                        // A `$` stands for itself only before these
                        '$' if next(i + 1).is_some_and(|c| !matches!(c, '"' | ' ' | '|' | ')' | '/' | '.' | ',')) => {
                            let (name, end) = variable(i)?;
                            w.push(Ch::V(name));
                            i = end;
                            continue;
                        }
                        '\\' if matches!(next(i + 1), Some('"' | '\\' | '$' | '`')) => {
                            w.push(Ch::C(s[i + 1], true));
                            i += 1;
                        }
                        '\\' if next(i + 1) == Some('\n') => i += 1,
                        c => w.push(Ch::C(c, true)),
                    }
                    i += 1;
                }
            }
            '`' => return None,
            '$' => {
                let (name, end) = variable(i)?;
                word.get_or_insert_default().push(Ch::V(name));
                i = end;
                continue;
            }
            '\\' => match next(i + 1)? {
                '\n' => i += 1,
                c => {
                    word.get_or_insert_default().push(Ch::C(c, true));
                    i += 1;
                }
            },
            c if c.is_control() => return None,
            c => word.get_or_insert_default().push(Ch::C(c, false)),
        }
        i += 1;
    }
    out.extend(word.take().map(Token::Word));
    Some(out)
}

/// Where a redirection at `i` (its `>`) ends, when it writes no file: to /dev/null, or one stream into the other
fn to_nowhere(s: &[char], i: usize) -> Option<usize> {
    let rest: String = s[i + 1..].iter().take(16).collect();
    let ends = |at: usize| s.get(at).is_none_or(|c| matches!(c, ' ' | '\t' | '\n' | ';' | '|' | '&' | ')'));
    if rest.starts_with("&1") || rest.starts_with("&2") {
        return ends(i + 3).then_some(i + 3);
    }
    let twice = usize::from(rest.starts_with('>'));
    let spaces = rest[twice..].chars().take_while(|c| *c == ' ').count();
    let end = i + 1 + twice + spaces + "/dev/null".len();
    (rest[twice + spaces..].starts_with("/dev/null") && ends(end)).then_some(end)
}

/// The words `{a,b}` stands for. None for a range (`{1..9}`)
fn braces(word: &[Ch]) -> Option<Vec<Vec<Ch>>> {
    let plain = |c: &Ch, want: char| matches!(c, Ch::C(c, false) if *c == want);
    for open in 0..word.len() {
        if !plain(&word[open], '{') {
            continue;
        }
        let (mut depth, mut cuts, mut close) = (0, vec![open], None);
        for (i, c) in word.iter().enumerate().skip(open + 1) {
            if plain(c, '{') {
                depth += 1;
            } else if plain(c, '}') {
                if depth == 0 {
                    close = Some(i);
                    break;
                }
                depth -= 1;
            } else if depth == 0 && plain(c, ',') {
                cuts.push(i);
            }
        }
        let Some(close) = close else { continue };
        if cuts.len() == 1 {
            if word[open..close].windows(2).any(|w| plain(&w[0], '.') && plain(&w[1], '.')) {
                return None;
            }
            continue;
        }
        cuts.push(close);
        let mut out = Vec::new();
        for pair in cuts.windows(2) {
            let one: Vec<Ch> = word[..open].iter().chain(&word[pair[0] + 1..pair[1]]).chain(&word[close + 1..]).cloned().collect();
            out.extend(braces(&one)?);
            if out.len() > 256 {
                return None;
            }
        }
        return Some(out);
    }
    Some(vec![word.to_vec()])
}

/// Whether a file name matches one part of a pattern. Sets of characters count as matching anything
fn matches_name(pattern: &str, name: &str) -> bool {
    if name.starts_with('.') && !pattern.starts_with('.') {
        return false;
    }
    if pattern.contains(['[', '\\']) {
        return true;
    }
    fn go(p: &[char], n: &[char]) -> bool {
        match p.first() {
            None => n.is_empty(),
            Some('*') => {
                let rest = &p[p.iter().take_while(|c| **c == '*').count()..];
                (0..=n.len()).any(|i| go(rest, &n[i..]))
            }
            Some('?') => !n.is_empty() && go(&p[1..], &n[1..]),
            Some(c) => n.first() == Some(c) && go(&p[1..], &n[1..]),
        }
    }
    // A pattern with many stars takes very long to rule out
    pattern.matches('*').count() > 4 || go(&pattern.chars().collect::<Vec<_>>(), &name.chars().collect::<Vec<_>>())
}

/// The paths a pattern matches from `cwd`, written the way the shell would. None when there are too many
fn glob(pattern: &str, cwd: &Path) -> Option<Vec<String>> {
    let absolute = pattern.starts_with('/');
    let mut found = vec![if absolute { "/".to_string() } else { String::new() }];
    for part in pattern.split('/').filter(|p| !p.is_empty()) {
        let mut next = Vec::new();
        for base in &found {
            let join = |name: &str| if base.is_empty() || base == "/" { format!("{base}{name}") } else { format!("{base}/{name}") };
            if !part.contains(['*', '?', '[']) {
                next.push(join(part));
                continue;
            }
            // zsh walks `**` down (not through links); in bash it is one level, which is among those
            let deep = part.contains("**");
            if deep {
                next.push(base.clone());
            }
            let mut dirs = vec![base.clone()];
            while let Some(dir) = dirs.pop() {
                for entry in std::fs::read_dir(cwd.join(&dir)).into_iter().flatten().flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if !matches_name(part, &name) {
                        continue;
                    }
                    let path = if dir.is_empty() || dir == "/" { format!("{dir}{name}") } else { format!("{dir}/{name}") };
                    if deep && entry.file_type().is_ok_and(|t| t.is_dir()) {
                        dirs.push(path.clone());
                    }
                    next.push(path);
                    if next.len() > MAX_MATCHES {
                        return None;
                    }
                }
            }
        }
        found = next;
    }
    found.retain(|p| !p.is_empty() && std::fs::symlink_metadata(cwd.join(p)).is_ok());
    Some(found)
}

/// What a program's words may be
struct Rule {
    /// Options of one letter without a value
    flags: &'static str,
    /// Those with a value. It is judged like a path, which numbers pass
    values: &'static str,
    /// Those whose value is text, never a path
    texts: &'static str,
    longs: &'static [&'static str],
    long_texts: &'static [&'static str],
    /// The first word that is not an option is a pattern or a script, unless one of these options gave it
    pattern: Option<&'static [&'static str]>,
    /// At most this many paths
    max: usize,
}

const PLAIN: Rule = Rule { flags: "", values: "", texts: "", longs: &[], long_texts: &[], pattern: None, max: usize::MAX };
const GREP: Rule = Rule {
    flags: "abcEFGHhiIlLnNoPpqRrsUvwxyzZ",
    values: "ABCmfdD",
    texts: "e",
    longs: &[
        "after-context",
        "before-context",
        "binary-files",
        "color",
        "colour",
        "context",
        "count",
        "exclude",
        "exclude-dir",
        "extended-regexp",
        "files-with-matches",
        "files-without-match",
        "fixed-strings",
        "ignore-case",
        "include",
        "invert-match",
        "line-number",
        "line-regexp",
        "max-count",
        "no-filename",
        "no-messages",
        "null",
        "only-matching",
        "perl-regexp",
        "quiet",
        "recursive",
        "silent",
        "text",
        "with-filename",
        "word-regexp",
    ],
    long_texts: &["regexp"],
    pattern: Some(&["e", "f", "regexp"]),
    max: usize::MAX,
};
const RG: Rule = Rule {
    flags: "abcFHhiIlLnNoPpqsSuUvwx.0",
    values: "ABCmfjMtTEd",
    texts: "egr",
    longs: &[
        "after-context",
        "before-context",
        "case-sensitive",
        "color",
        "column",
        "context",
        "count",
        "count-matches",
        "files",
        "files-with-matches",
        "files-without-match",
        "fixed-strings",
        "follow",
        "heading",
        "hidden",
        "ignore-case",
        "invert-match",
        "json",
        "line-number",
        "max-columns",
        "max-count",
        "max-depth",
        "multiline",
        "multiline-dotall",
        "no-filename",
        "no-heading",
        "no-ignore",
        "no-ignore-vcs",
        "no-line-number",
        "no-messages",
        "null",
        "only-matching",
        "pcre2",
        "quiet",
        "smart-case",
        "sort",
        "sortr",
        "stats",
        "text",
        "trim",
        "type",
        "type-list",
        "type-not",
        "vimgrep",
        "with-filename",
        "word-regexp",
    ],
    long_texts: &["regexp", "glob", "iglob", "replace"],
    pattern: Some(&["e", "f", "regexp", "files", "type-list"]),
    max: usize::MAX,
};

/// Programs that only read, whatever they are given of these. Writing or running options (`sort -o`, `rg --pre`) are
/// left out, and an option not listed here does not pass
fn rule(program: &str) -> Option<Rule> {
    Some(match program {
        "cat" | "tac" | "nl" | "rev" => Rule { flags: "AbeEnstTuv", values: "bhinsvw", ..PLAIN },
        "head" | "tail" => Rule { flags: "0123456789fFqrv", values: "nc", longs: &["lines", "bytes", "quiet", "verbose"], ..PLAIN },
        "wc" => Rule { flags: "clLmw", longs: &["lines", "words", "bytes", "chars", "max-line-length"], ..PLAIN },
        "ls" => Rule {
            flags: "1aAbBcCdeFfghiklmnopqrRsStTuUvwxXyZ@O",
            longs: &[
                "all",
                "almost-all",
                "color",
                "directory",
                "full-time",
                "group-directories-first",
                "human-readable",
                "recursive",
                "reverse",
                "size",
                "sort",
                "time",
            ],
            ..PLAIN
        },
        "stat" => Rule { flags: "FlLnqrsx", texts: "ct", values: "f", long_texts: &["format", "printf"], ..PLAIN },
        "du" => Rule {
            flags: "achkmsx0",
            values: "d",
            longs: &["all", "apparent-size", "bytes", "human-readable", "max-depth", "summarize", "total"],
            texts: "I",
            long_texts: &["exclude"],
            ..PLAIN
        },
        "file" => Rule { flags: "bhiIkLNprsz", longs: &["brief", "mime", "mime-type", "mime-encoding"], ..PLAIN },
        "tree" => Rule { flags: "aACdDfFghiJnNpqrsStuvXx", values: "L", texts: "IP", longs: &["dirsfirst", "gitignore", "noreport", "prune"], ..PLAIN },
        "cut" => Rule {
            flags: "nsz",
            values: "bcf",
            texts: "d",
            longs: &["bytes", "characters", "complement", "fields", "only-delimited"],
            long_texts: &["delimiter", "output-delimiter"],
            ..PLAIN
        },
        "sort" => Rule {
            flags: "bcCdfghiMnrRsuVz",
            values: "k",
            texts: "t",
            longs: &["check", "ignore-case", "key", "numeric-sort", "human-numeric-sort", "reverse", "stable", "unique", "version-sort"],
            ..PLAIN
        },
        // A second file would be written to
        "uniq" => Rule { flags: "cdDiu", values: "fsw", longs: &["count", "repeated", "unique", "ignore-case"], max: 1, ..PLAIN },
        "comm" => Rule { flags: "123i", ..PLAIN },
        "paste" => Rule { flags: "s", texts: "d", ..PLAIN },
        "fold" => Rule { flags: "bs", values: "w", ..PLAIN },
        "column" => Rule { flags: "tx", values: "c", texts: "s", ..PLAIN },
        "diff" => Rule {
            flags: "abBdiNpqrstTuwyc0123456789",
            values: "UCW",
            texts: "xI",
            longs: &[
                "brief",
                "color",
                "ignore-all-space",
                "ignore-blank-lines",
                "ignore-case",
                "ignore-space-change",
                "recursive",
                "side-by-side",
                "unified",
                "suppress-common-lines",
            ],
            long_texts: &["exclude", "label"],
            ..PLAIN
        },
        "cmp" => Rule { flags: "bls", values: "in", ..PLAIN },
        "shasum" | "sha1sum" | "sha256sum" | "sha512sum" | "md5sum" | "cksum" | "md5" => Rule { flags: "bqrt", values: "a", ..PLAIN },
        "basename" | "dirname" => Rule { flags: "az", texts: "s", ..PLAIN },
        "realpath" | "readlink" => Rule { flags: "efmnqsz", ..PLAIN },
        "test" | "[" => Rule { flags: "abcdefghklnopqrstuwxzLOGSN", longs: &[], ..PLAIN },
        "grep" | "egrep" | "fgrep" => GREP,
        "rg" => RG,
        "jq" => Rule {
            flags: "acCeMnrRsS",
            longs: &[
                "ascii-output",
                "color-output",
                "compact-output",
                "exit-status",
                "join-output",
                "monochrome-output",
                "null-input",
                "raw-input",
                "raw-output",
                "slurp",
                "sort-keys",
                "tab",
            ],
            pattern: Some(&[]),
            ..PLAIN
        },
        "sed" => Rule {
            flags: "nErsuz",
            texts: "e",
            longs: &["quiet", "silent", "regexp-extended"],
            long_texts: &["expression"],
            pattern: Some(&["e", "expression"]),
            ..PLAIN
        },
        "awk" | "gawk" | "mawk" => Rule { texts: "Fv", pattern: Some(&[]), ..PLAIN },
        _ => return None,
    })
}

/// A sed script that prints, deletes or substitutes text: not one that reads or writes files or runs a program
fn sed_reads(script: &str) -> bool {
    let address = |s: &str| s.is_empty() || s.split(',').all(|a| a == "$" || a.strip_prefix('+').unwrap_or(a).parse::<u64>().is_ok());
    if let Some(rest) = script.strip_prefix('s') {
        let Some(mark) = rest.chars().next().filter(|c| c.is_ascii_punctuation() && *c != '\\') else { return false };
        // Exactly three marks, so every sed agrees where the flags start
        return !script.contains('\n')
            && rest.matches(mark).count() == 3
            && rest.rsplit(mark).next().is_some_and(|flags| flags.chars().all(|c| matches!(c, 'g' | 'p' | 'i' | 'I' | '0'..='9')));
    }
    if let Some((pattern, "p" | "d")) = script.strip_prefix('/').and_then(|r| r.rsplit_once('/')) {
        return !pattern.contains(['/', '\n']);
    }
    script
        .split([';', '\n'])
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .all(|c| c.strip_suffix(['p', 'd', 'q', '=']).is_some_and(|a| address(a.trim_end_matches('!').trim())))
}

/// Whether a text taken for a number could run a command
fn runs_in_numbers(word: &Word) -> bool {
    word.texts.iter().any(|t| t.contains(['$', '`']))
}

fn script_reads(program: &str, script: &str) -> bool {
    match program {
        "sed" => sed_reads(script),
        "awk" | "gawk" | "mawk" => !["system", "getline", "ENVIRON", "PROCINFO", "ARGV", ">", "|", "@"].iter().any(|w| script.contains(w)),
        // Its environment can hold keys, and it can load other files
        "jq" => !["env", "ENV", "import", "include"].iter().any(|w| script.contains(w)),
        _ => true,
    }
}

impl Reader<'_> {
    fn peek_word(&self) -> Option<String> {
        let Token::Word(word) = self.tokens.get(self.at)? else { return None };
        word.iter().map(|c| if let Ch::C(c, false) = c { Some(*c) } else { None }).collect()
    }

    fn op(&mut self, op: &str) -> bool {
        let found = matches!(self.tokens.get(self.at), Some(Token::Op(o)) if *o == op);
        self.at += usize::from(found);
        found
    }

    fn keyword(&mut self, word: &str) -> Option<()> {
        (self.peek_word().as_deref() == Some(word)).then(|| self.at += 1)
    }

    /// Commands up to one of `ends` (left there) or a closing parenthesis
    fn list(&mut self, ends: &[&str]) -> Option<()> {
        // Whether the next command runs for certain
        let mut certain = true;
        loop {
            while self.op(";") {
                certain = true;
            }
            if self.at == self.tokens.len() || matches!(self.tokens[self.at], Token::Op(")")) || self.peek_word().is_some_and(|w| ends.contains(&w.as_str())) {
                return Some(());
            }
            let piped = self.in_pipeline();
            loop {
                let before = self.cwds.clone();
                self.command(certain && !piped)?;
                if !(certain && !piped && self.depth == 0) {
                    for dir in before {
                        if !self.cwds.contains(&dir) {
                            self.cwds.push(dir);
                        }
                    }
                }
                if !self.op("|") {
                    break;
                }
            }
            if self.op("&&") || self.op("||") {
                certain = false;
            } else if !matches!(self.tokens.get(self.at), None | Some(Token::Op(";" | ")"))) {
                return None;
            }
        }
    }

    /// Whether the command here is one side of a pipe (looking ahead to where it ends)
    fn in_pipeline(&self) -> bool {
        let mut depth = 0;
        for token in &self.tokens[self.at..] {
            match token {
                Token::Op("(") => depth += 1,
                Token::Op(")") if depth == 0 => return false,
                Token::Op(")") => depth -= 1,
                Token::Op("|") if depth == 0 => return true,
                Token::Op(";" | "&&" | "||") if depth == 0 => return false,
                _ => {}
            }
        }
        false
    }

    fn command(&mut self, certain: bool) -> Option<()> {
        if self.op("(") {
            let (cwds, vars) = (self.cwds.clone(), self.vars.clone());
            self.depth += 1;
            self.list(&[])?;
            self.depth -= 1;
            self.op(")").then_some(())?;
            (self.cwds, self.vars) = (cwds, vars);
            return Some(());
        }
        match self.peek_word().as_deref() {
            Some("!") => {
                self.at += 1;
                self.command(false)
            }
            Some("for") => {
                self.at += 1;
                let name = self.peek_word().filter(|n| may_set(n))?;
                self.at += 1;
                self.keyword("in")?;
                let mut values = Vec::new();
                for word in self.words()? {
                    values.extend(self.loop_values(&word)?);
                }
                (!values.is_empty() && values.len() <= MAX_MATCHES && self.op(";")).then_some(())?;
                while self.op(";") {}
                self.keyword("do")?;
                let started = self.cwds.clone();
                let shadowed = self.vars.insert(name.clone(), values);
                self.depth += 1;
                self.list(&["done"])?;
                self.keyword("done")?;
                self.depth -= 1;
                // What it holds after the loop is not known
                self.vars.remove(&name);
                // A second round starts where the first one ended
                (shadowed.is_none() && self.cwds == started).then_some(())
            }
            Some("if") => {
                self.at += 1;
                self.depth += 1;
                self.list(&["then"])?;
                self.keyword("then")?;
                self.list(&["elif", "else", "fi"])?;
                while self.keyword("elif").is_some() {
                    self.list(&["then"])?;
                    self.keyword("then")?;
                    self.list(&["elif", "else", "fi"])?;
                }
                if self.keyword("else").is_some() {
                    self.list(&["fi"])?;
                }
                self.keyword("fi")?;
                self.depth -= 1;
                Some(())
            }
            _ => self.simple(certain),
        }
    }

    /// The words up to the next operator, checking what `<` reads
    fn words(&mut self) -> Option<Vec<Word>> {
        let mut out = Vec::new();
        loop {
            match self.tokens.get(self.at).cloned() {
                Some(Token::Word(word)) => {
                    self.at += 1;
                    for one in braces(&word)? {
                        out.push(self.fill(&one)?);
                    }
                }
                Some(Token::ReadFrom) => {
                    let Some(Token::Word(word)) = self.tokens.get(self.at + 1).cloned() else { return None };
                    self.at += 2;
                    let file = self.fill(&word)?;
                    self.may_read(&file).then_some(())?;
                }
                _ => return Some(out),
            }
        }
    }

    fn fill(&self, word: &[Ch]) -> Option<Word> {
        // `~` is another folder, and zsh reads `=name` as where that program is
        if matches!(word, [Ch::C('~', false), ..] | [Ch::C('=', false), Ch::C(_, _) | Ch::V(_), ..]) && !matches!(word, [Ch::C('=', false), Ch::C('=', false)])
        {
            return None;
        }
        let mut texts = vec![String::new()];
        let mut glob = false;
        for ch in word {
            match ch {
                Ch::C(c, quoted) => {
                    glob |= !quoted && matches!(c, '*' | '?' | '[');
                    texts.iter_mut().for_each(|t| t.push(*c));
                }
                Ch::V(name) if name == "?" => texts.iter_mut().for_each(|t| t.push('0')),
                Ch::V(name) => {
                    let values = self.vars.get(name)?;
                    (texts.len() * values.len() <= MAX_MATCHES).then_some(())?;
                    texts = texts.iter().flat_map(|t| values.iter().map(move |v| format!("{t}{v}"))).collect();
                }
            }
        }
        // `[` alone is the program
        Some(Word { glob: glob && texts != ["["], texts })
    }

    /// What a loop's variable can be. Unquoted, a value with a space would become two words, and one that starts with
    /// `-` an option
    fn loop_values(&self, word: &Word) -> Option<Vec<String>> {
        let mut values = Vec::new();
        for text in &word.texts {
            let mut found = Vec::new();
            if word.glob {
                for cwd in &self.cwds {
                    found.extend(glob(text, cwd)?);
                }
            }
            if found.is_empty() {
                found.push(text.clone());
            }
            values.extend(found);
        }
        values.iter().all(|v| !v.is_empty() && !v.starts_with(['-', '~', '=']) && !v.contains(|c: char| c.is_whitespace() || c.is_control())).then_some(values)
    }

    fn inside(&self, path: &str) -> bool {
        if path == "/dev/null" || path == "-" {
            return true;
        }
        !path.starts_with('~') && self.cwds.iter().all(|cwd| super::permissions::inside(&[cwd.join(path)], self.roots))
    }

    /// Whether everything the word can name is inside the folders
    fn may_read(&self, word: &Word) -> bool {
        word.texts.iter().all(|text| {
            if !word.glob {
                return self.inside(text);
            }
            self.inside(text)
                && self.cwds.iter().all(|cwd| {
                    // A file named like an option would be one
                    glob(text, cwd).is_some_and(|found| found.iter().all(|p| !p.starts_with('-') && self.inside(p)))
                })
        })
    }

    /// Whether no link below what the words name leads outside (for programs that follow them)
    fn links_stay(&self, words: &[&Word]) -> bool {
        let here = Word { texts: vec![".".into()], glob: false };
        let words = if words.is_empty() { &[&here][..] } else { words };
        let mut left = MAX_WALK;
        words.iter().all(|word| {
            !word.glob
                && word.texts.iter().all(|text| {
                    self.cwds.iter().all(|cwd| {
                        let mut dirs = vec![cwd.join(text)];
                        while let Some(dir) = dirs.pop() {
                            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                                if left == 0 {
                                    return false;
                                }
                                left -= 1;
                                match entry.file_type() {
                                    Ok(t) if t.is_dir() => dirs.push(entry.path()),
                                    Ok(t) if t.is_symlink() && !super::permissions::inside(&[entry.path()], self.roots) => return false,
                                    _ => {}
                                }
                            }
                        }
                        true
                    })
                })
        })
    }

    fn simple(&mut self, certain: bool) -> Option<()> {
        // `name=text` as a command of its own, where it is sure to have run before what follows
        if let Some(Token::Word(word)) = self.tokens.get(self.at)
            && let Some(eq) = word.iter().position(|c| matches!(c, Ch::C('=', false)))
            && let Some(name) = word[..eq].iter().map(|c| if let Ch::C(c, false) = c { Some(*c) } else { None }).collect::<Option<String>>()
            && !name.is_empty()
            && name.chars().all(is_name)
        {
            (certain && self.depth == 0 && may_set(&name)).then_some(())?;
            let value = self.fill(&word[eq + 1..])?;
            (!value.glob).then_some(())?;
            let values = self.loop_values(&value)?;
            self.at += 1;
            matches!(self.tokens.get(self.at), None | Some(Token::Op(";" | "&&"))).then_some(())?;
            self.vars.insert(name, values);
            return Some(());
        }
        let words = self.words()?;
        let (program, args) = words.split_first()?;
        if program.glob {
            return None;
        }
        match (program.fixed()?, args) {
            ("true" | "false" | "pwd" | ":", []) => Some(()),
            ("echo", args) => args.iter().all(|w| !w.glob || self.may_read(w)).then_some(()),
            // zsh works out what stands for a number, and runs a command in it
            ("printf", [format, args @ ..]) => {
                (!format.glob && format.texts.iter().all(|t| !t.starts_with('-')) && args.iter().all(|w| !w.glob && !runs_in_numbers(w))).then_some(())
            }
            ("tr", args) => args.iter().all(|w| !w.glob).then_some(()),
            ("seq", args) => args.iter().all(|w| w.fixed().is_some_and(|t| t.parse::<i64>().is_ok())).then_some(()),
            ("date", args) => args.iter().all(|w| w.fixed().is_some_and(|t| t.starts_with('+') || t == "-u")).then_some(()),
            ("which" | "type", args) => args.iter().all(|w| w.fixed().is_some_and(|t| !t.contains('/'))).then_some(()),
            ("command", [v, names @ ..]) if v.fixed() == Some("-v") => names.iter().all(|w| w.fixed().is_some_and(|t| !t.contains('/'))).then_some(()),
            ("cd", [dir]) => {
                let text = dir.fixed().filter(|t| !dir.glob && !t.starts_with('-') && !t.is_empty())?;
                (self.inside(text) && self.cwds.iter().all(|cwd| cwd.join(text).is_dir())).then_some(())?;
                self.cwds = self.cwds.iter().map(|cwd| normal(&cwd.join(text))).collect();
                self.cwds.dedup();
                Some(())
            }
            ("find", args) => self.find(args).then_some(()),
            ("git", args) => self.git(args),
            (name, args) => self.ruled(name, args, &rule(name)?).then_some(()),
        }
    }

    fn ruled(&self, program: &str, args: &[Word], rule: &Rule) -> bool {
        // `[ -f a ]`
        let args = match args {
            [rest @ .., last] if program == "[" => {
                if last.fixed() != Some("]") {
                    return false;
                }
                rest
            }
            _ => args,
        };
        if matches!(program, "test" | "[") && args.iter().any(runs_in_numbers) {
            return false;
        }
        let mut operands: Vec<&Word> = Vec::new();
        let mut scripts: Vec<String> = Vec::new();
        let mut given = false;
        let mut follows = program == "diff" && args.iter().any(|w| w.fixed().is_some_and(|t| t.starts_with('-') && (t.contains('r') || t == "--recursive")));
        let mut options = true;
        let mut args = args.iter();
        while let Some(word) = args.next() {
            let option = options && word.texts.iter().any(|t| t.starts_with('-') && t.len() > 1);
            if !option {
                operands.push(word);
                continue;
            }
            let Some(text) = word.fixed() else { return false };
            if text == "--" {
                options = false;
                continue;
            }
            // Where the pattern is depends on the program's own reading of a late `-e`
            let gives = |name: &str, given: &mut bool| {
                let is = rule.pattern.is_some_and(|by| by.contains(&name));
                *given |= is;
                !is || operands.is_empty()
            };
            if let Some(long) = text.strip_prefix("--") {
                let (name, value) = long.split_once('=').map_or((long, None), |(n, v)| (n, Some(v)));
                if !gives(name, &mut given) {
                    return false;
                }
                follows |= name == "follow";
                if rule.long_texts.contains(&name) {
                    let Some(value) = value.or_else(|| args.next().and_then(Word::fixed)) else { return false };
                    if name == "expression" {
                        scripts.push(value.to_string());
                    }
                } else if !rule.longs.contains(&name) || value.is_some_and(|v| !self.inside(v)) {
                    return false;
                }
                continue;
            }
            if word.glob {
                return false;
            }
            for (i, c) in text.char_indices().skip(1) {
                if !gives(c.encode_utf8(&mut [0; 4]), &mut given) {
                    return false;
                }
                follows |= matches!((program, c), ("grep" | "egrep" | "fgrep", 'R') | ("rg", 'L'));
                // Values first: `cat -b` takes none, `nl -b a` one, and judging a file as one more path is harmless
                if rule.flags.contains(c) {
                    continue;
                }
                let is_text = rule.texts.contains(c);
                if !is_text && !rule.values.contains(c) {
                    return false;
                }
                let rest = &text[i + c.len_utf8()..];
                let value = if rest.is_empty() { args.next().cloned() } else { Some(Word { texts: vec![rest.to_string()], glob: false }) };
                let Some(value) = value else { return false };
                if !is_text && !self.may_read(&value) {
                    return false;
                }
                if program == "sed" && c == 'e' {
                    let Some(script) = value.fixed() else { return false };
                    scripts.push(script.to_string());
                }
                break;
            }
        }
        let skip = usize::from(rule.pattern.is_some() && !given);
        let (pattern, paths) = operands.split_at(skip.min(operands.len()));
        if pattern.iter().any(|w| w.glob) {
            return false;
        }
        for script in pattern {
            let Some(script) = script.fixed() else {
                if matches!(program, "sed" | "awk" | "gawk" | "mawk" | "jq") {
                    return false;
                }
                continue;
            };
            scripts.push(script.to_string());
        }
        scripts.iter().all(|s| script_reads(program, s))
            && paths.len() <= rule.max
            && (!follows || self.links_stay(paths))
            // `[ "$a" = b ]` compares texts; what it says of a file elsewhere is only that it is there
            && paths.iter().all(|w| self.may_read(w))
    }

    fn find(&self, args: &[Word]) -> bool {
        const TESTS: [&str; 22] = [
            "-type",
            "-maxdepth",
            "-mindepth",
            "-size",
            "-mtime",
            "-mmin",
            "-ctime",
            "-newer",
            "-perm",
            "-depth",
            "-print",
            "-print0",
            "-prune",
            "-not",
            "-o",
            "-or",
            "-a",
            "-and",
            "!",
            "(",
            ")",
            "-empty",
        ];
        const NAMED: [&str; 8] = ["-name", "-iname", "-path", "-ipath", "-wholename", "-regex", "-iregex", "-printf"];
        let mut args = args.iter();
        while let Some(word) = args.next() {
            match word.fixed() {
                Some(t) if NAMED.contains(&t) => {
                    if args.next().is_none_or(|w| w.fixed().is_none()) {
                        return false;
                    }
                }
                Some(t) if TESTS.contains(&t) || t == "-ls" || t == "-E" => {}
                _ if word.texts.iter().any(|t| t.starts_with('-')) || !self.may_read(word) => return false,
                _ => {}
            }
        }
        true
    }

    /// Git runs what the settings of the repository it finds say. The session's own repository was trusted; one lying
    /// inside it was not
    fn own_repository(&self, cwds: &[PathBuf]) -> bool {
        cwds.iter().all(|cwd| {
            for dir in cwd.ancestors() {
                if self.roots.iter().any(|r| super::permissions::same_place(r, dir)) {
                    return true;
                }
                if dir.join(".git").symlink_metadata().is_ok()
                    || (dir.join("HEAD").symlink_metadata().is_ok() && dir.join("objects").symlink_metadata().is_ok())
                {
                    return false;
                }
            }
            false
        })
    }

    fn git(&mut self, args: &[Word]) -> Option<()> {
        let before = self.cwds.clone();
        let mut args = args;
        loop {
            match args {
                [c, dir, rest @ ..] if c.fixed() == Some("-C") => {
                    let text = dir.fixed().filter(|_| !dir.glob)?;
                    (self.inside(text) && self.cwds.iter().all(|cwd| cwd.join(text).is_dir())).then_some(())?;
                    self.cwds = self.cwds.iter().map(|cwd| normal(&cwd.join(text))).collect();
                    args = rest;
                }
                [p, rest @ ..] if p.fixed() == Some("--no-pager") => args = rest,
                _ => break,
            }
        }
        let (sub, rest) = args.split_first()?;
        let ok = self.own_repository(&self.cwds) && self.git_reads(sub.fixed()?, rest);
        self.cwds = before;
        ok.then_some(())
    }

    fn git_reads(&self, sub: &str, args: &[Word]) -> bool {
        let texts: Option<Vec<&str>> = args.iter().map(Word::fixed).collect();
        // Those that change something when given a name
        let only = |options: &[&str], named: &[&str]| {
            texts.as_ref().is_some_and(|texts| {
                let lists = texts.iter().any(|t| named.contains(t));
                texts.iter().all(|t| {
                    if t.starts_with('-') { options.contains(t) || named.contains(t) || t.starts_with("--sort=") || t.starts_with("--format=") } else { lists }
                })
            })
        };
        match sub {
            "status" | "log" | "show" | "diff" | "ls-files" | "ls-tree" | "blame" | "rev-parse" | "rev-list" | "describe" | "shortlog" | "cat-file"
            | "merge-base" | "diff-tree" | "name-rev" | "show-ref" | "for-each-ref" | "grep" | "check-ignore" | "count-objects" | "whatchanged" => {
                self.git_options(sub, args)
            }
            "branch" => only(&["-a", "-r", "-v", "-vv", "-av", "-avv", "--all", "--remotes", "--verbose", "--show-current", "--no-color"], &["--list", "-l"]),
            "tag" => only(&["-n", "-n1"], &["--list", "-l"]),
            "remote" => matches!(texts.as_deref(), Some([] | ["-v"] | ["get-url", _])),
            "worktree" => matches!(texts.as_deref(), Some(["list"] | ["list", "--porcelain"])),
            "stash" => args.split_first().is_some_and(|(what, rest)| match what.fixed() {
                Some("list") => self.git_options("log", rest),
                Some("show") => self.git_options("diff", rest),
                _ => false,
            }),
            "reflog" => args.is_empty() || (args[0].fixed() == Some("show") && self.git_options("log", &args[1..])),
            _ => false,
        }
    }

    /// The options of git's reading commands are many; the few that write a file or run a program are refused, also
    /// shortened the way git accepts
    fn git_options(&self, sub: &str, args: &[Word]) -> bool {
        const NEVER: [&str; 7] = ["output", "ext-diff", "textconv", "open-files-in-pager", "filters", "show-signature", "exec"];
        const TEXTS: [&str; 12] = ["format", "pretty", "grep", "author", "committer", "since", "until", "after", "before", "date", "exclude", "sort"];
        let searches = sub == "grep";
        let picks = matches!(sub, "log" | "show" | "diff" | "whatchanged");
        let mut given = false;
        let mut operands: Vec<&Word> = Vec::new();
        let mut options = true;
        let mut args = args.iter();
        while let Some(word) = args.next() {
            if !options || !word.texts.iter().any(|t| t.starts_with('-') && t.len() > 1) {
                operands.push(word);
                continue;
            }
            let Some(text) = word.fixed() else { return false };
            if text == "--" {
                options = false;
                // `git grep pattern -- path`
                continue;
            }
            if let Some(long) = text.strip_prefix("--") {
                let (name, value) = long.split_once('=').map_or((long, None), |(n, v)| (n, Some(v)));
                if name.len() < 2 || NEVER.iter().any(|n| n.starts_with(name) || name.starts_with(n)) {
                    return false;
                }
                if !TEXTS.contains(&name) && value.is_some_and(|v| !self.inside(v)) {
                    return false;
                }
                continue;
            }
            let (first, rest) = (text.chars().nth(1).unwrap_or_default(), text.get(2..).unwrap_or_default());
            if text.contains('O') || word.glob {
                return false;
            }
            let is_text = (searches && first == 'e') || (picks && matches!(first, 'S' | 'G'));
            if searches && text[1..].contains(['e', 'f']) {
                // Only on its own, before anything else
                if !matches!(first, 'e' | 'f') || !operands.is_empty() {
                    return false;
                }
                given = true;
            }
            let takes = is_text || (searches && matches!(first, 'f' | 'A' | 'B' | 'C' | 'm'));
            if takes && rest.is_empty() {
                let Some(value) = args.next() else { return false };
                if !is_text && !self.may_read(value) {
                    return false;
                }
            } else if !is_text && !self.inside(rest) {
                return false;
            }
        }
        let skip = usize::from(searches && !given).min(operands.len());
        operands[..skip].iter().all(|w| !w.glob) && operands[skip..].iter().all(|w| self.may_read(w))
    }
}

/// Whether a command may use this name for a variable: not one that changes how the shell finds or runs programs
/// (zsh ties `path` to PATH)
fn may_set(name: &str) -> bool {
    let plain = name.len() <= 2 || !name.chars().any(|c| c.is_ascii_uppercase());
    let own = ["argv", "status", "aliases", "functions", "commands", "options", "prompt", "signals"];
    plain && name.chars().all(is_name) && name.starts_with(|c: char| c.is_ascii_alphabetic()) && !name.contains("path") && !own.contains(&name)
}

/// The path without `.` and `..` (the folders exist and were judged where they really are)
fn normal(path: &Path) -> PathBuf {
    if let Some(real) = crate::prompt_file::plain_canonical(path) {
        return real;
    }
    path.components().filter(|c| !matches!(c, Component::CurDir)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn folder(name: &str) -> (Folder, PathBuf) {
        let base = std::env::temp_dir().join(format!("plyfold-read-commands-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let work = base.join("work");
        for dir in ["lib", "migrations", "src/deep", "nested/.git", "bare/objects"] {
            std::fs::create_dir_all(work.join(dir)).unwrap();
        }
        std::fs::create_dir_all(base.join("outside")).unwrap();
        for file in ["lib/contact.ts", "migrations/1.sql", "migrations/2.sql", "src/a.rs", "src/deep/b.rs", "a.txt", "bare/HEAD"] {
            std::fs::write(work.join(file), "x\n").unwrap();
        }
        std::fs::write(base.join("outside/secret"), "s\n").unwrap();
        (Folder(base.clone()), crate::prompt_file::plain_canonical(&work).unwrap())
    }

    fn passes(work: &Path, command: &str) -> bool {
        let at = [work.to_path_buf()];
        only_reads(command, &at, &at).is_some()
    }

    #[test]
    fn looking_around_passes() {
        let (_keep, work) = folder("pass");
        // With `/` on Windows too: the shell takes an unquoted `\` away
        let here = work.display().to_string().replace('\\', "/");
        for command in [
            // The one that was declined
            "git ls-files | grep -v -E '\\.(png|jpg|svg|woff2?|mp4|webm)$' | head -100; for f in lib/contact.ts migrations/* routes/_middleware.ts wrangler.jsonc; do echo \"=== $f\"; cat -n \"$f\"; done",
            "ls -la",
            "ls -la src 2>/dev/null || echo none",
            "cat a.txt && wc -l src/*.rs",
            &format!("cd {here} && git status --short"),
            &format!("cat {here}/a.txt"),
            "cd src && cat ../a.txt",
            "(cd src; ls); ls lib",
            "sed -n '1,80p' src/a.rs",
            "sed -n 1,5p src/a.rs; sed -n '10,$p' a.txt",
            "sed 's/^x//' a.txt",
            "grep -rn --include=*.{ts,tsx} \"/api/users\" src | sort | uniq -c | sort -rn | head -20",
            "grep -e /api a.txt",
            "rg -n 'fn main' -g '*.rs' src",
            "rg --files | head",
            "find . -name '*.rs' -not -path './node_modules/*' | wc -l",
            "find src -type f \\( -name '*.rs' -o -name '*.ts' \\)",
            "git log --oneline -20 -- src",
            "git log -S'/api' --format='%h %s' main..HEAD",
            "git show HEAD:src/a.rs | head -50",
            "git diff --stat HEAD~3",
            "git grep -n \"needle\" -- src",
            "git branch -a; git branch --show-current; git remote -v; git stash list",
            "git -C src log -3",
            "f=src/a.rs; cat $f",
            "if [ -f a.txt ]; then cat a.txt; else echo no; fi",
            "awk '{print $1}' a.txt | cut -d/ -f1 | tr a-z A-Z",
            "awk -F: 'NR==1{print $2}' a.txt",
            "jq -r '.name' package.json",
            "# look\nls\n\ncat a.txt",
            "cat < a.txt",
            "ls missing 2>&1; echo $?",
            "diff -u a.txt src/a.rs",
        ] {
            assert!(passes(&work, command), "{command}");
        }
    }

    #[test]
    fn anything_else_does_not() {
        let (_keep, work) = folder("refuse");
        for command in [
            // Writing
            "rm a.txt",
            "echo x > a.txt",
            "echo x >> a.txt",
            "echo x >/dev/nullx",
            "cat a.txt 2>err",
            "sort -o a.txt a.txt",
            "sort --output=a.txt a.txt",
            "sort -uoa.txt a.txt",
            "uniq a.txt b.txt",
            "sed -i s/x/y/ a.txt",
            "sed -n -i 1p a.txt",
            "sed 'w out' a.txt",
            "sed 's/x/y/w out' a.txt",
            "sed 's/x/date/e' a.txt",
            "sed '1e date' a.txt",
            "sed -e 1p -e 'w out' a.txt",
            "tree -o out",
            "find . -delete",
            "find . -fprint out",
            "tee out",
            "git diff --output=out",
            "git diff --outp=out",
            "git branch new",
            "git branch -D main",
            "git tag v1",
            "git stash",
            "git checkout .",
            "git config user.name x",
            // Running something
            "npm test",
            "./run.sh",
            "src/a.rs",
            "find . -exec rm {} +",
            "find . -execdir sh -c x ';'",
            "ls | xargs rm",
            "rg --pre sh x",
            "rg --hostname-bin=sh x",
            "sort --compress-program=sh a.txt",
            "git grep -Osh x",
            "git grep --open-files-in-pager=sh x",
            "git -c core.pager=sh log",
            "git --exec-path=. log",
            "git log --ext-diff",
            "git log --ext",
            "awk 'BEGIN{system(\"date\")}'",
            "awk '{print > \"out\"}' a.txt",
            "awk -f a.txt",
            "PATH=. ls",
            "PATH=.; ls",
            "for path in src; do ls; done",
            "cat() { rm a.txt; }; cat",
            "ls & rm a.txt",
            "ls *(e:'rm a.txt':)",
            "echo $(rm a.txt)",
            "echo `rm a.txt`",
            "printf %d 'a[$(rm a.txt)]'",
            "[ 'a[$(rm a.txt)]' -eq 1 ]",
            "echo \"$(rm a.txt)\"",
            "cat <(rm a.txt)",
            "eval ls",
            "command rm a.txt",
            "date 010100002030",
            "$x a.txt",
            // Repositories nobody trusted
            "cd nested && git status",
            "git -C nested status",
            "git -C bare log",
            // Reading elsewhere
            "cat /etc/passwd",
            "cat ../outside/secret",
            "cat ~/.ssh/id_rsa",
            "cat \"$HOME/.ssh/id_rsa\"",
            "echo $API_KEY",
            "echo /etc/*",
            "cat {/etc/passwd,a.txt}",
            "cat a{b,/../../outside/secret}",
            "cat < /etc/passwd",
            "cat \"$@/etc/passwd\"",
            "grep x /etc/passwd",
            "grep x -e /etc/passwd",
            "grep -f/etc/passwd x",
            "grep -e x /etc/passwd",
            "for f in /etc/passwd; do cat $f; done",
            "for f in 'a /etc/passwd'; do cat $f; done",
            "for f in a; do cat $f/../../outside/secret; done",
            "for f in a; do :; done; cat $f/etc/passwd",
            "false && f=a; cat $f/etc/passwd",
            "cd / && ls",
            "cd ..; ls",
            "cd; ls",
            "cd -",
            "false && cd src; cat ../../outside/secret",
            "cd src; cat ../../outside/secret",
            "false && cd src/deep; cat ../../../work/a.txt",
            "cd missing; ls",
            "rg --files /etc",
            "find / -name x",
            "git diff --no-index a.txt /etc/passwd",
            "jq env a.txt",
            "wc --files0-from=/etc/passwd",
            "ls --unknown",
            // Not finished, or not understood
            "",
            "cat 'a",
            "for f in a; do cat $f",
            "while read f; do cat \"$f\"; done",
            "cat <<E\nx\nE",
        ] {
            assert!(!passes(&work, command) || command.is_empty(), "{command}");
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_link_leading_out_is_not_followed() {
        let (keep, work) = folder("links");
        std::os::unix::fs::symlink(keep.0.join("outside"), work.join("lib/out")).unwrap();
        std::os::unix::fs::symlink(work.join("a.txt"), work.join("src/in")).unwrap();
        for command in [
            "cat lib/out/secret",
            "cat lib/*/secret",
            "cat */*/secret",
            "cat lib/**/secret",
            "for f in lib/*; do cat $f/secret; done",
            "grep -R s lib",
            "grep -R s .",
            "rg -L s",
            "rg --follow s lib",
            "diff -r lib src",
            "cd lib && cat out/secret",
            "cd lib/out && ls",
        ] {
            assert!(!passes(&work, command), "{command}");
        }
        for command in ["grep -rn s lib", "grep -R x src", "cat src/*", "rg s lib"] {
            assert!(passes(&work, command), "{command}");
        }
    }

    #[test]
    fn a_file_named_like_an_option_is_not_given_to_a_program() {
        let (_keep, work) = folder("dash");
        std::fs::create_dir_all(work.join("odd")).unwrap();
        std::fs::write(work.join("odd/-oa.txt"), "").unwrap();
        assert!(!passes(&work, "cd odd && sort *"));
        assert!(passes(&work, "sort odd/*"));
    }

    #[test]
    fn it_tells_where_the_next_command_can_start() {
        let (_keep, work) = folder("cwd");
        let at = [work.clone()];
        let ends = |command: &str| only_reads(command, &at, &at).unwrap();
        assert_eq!(ends("ls"), std::slice::from_ref(&work));
        assert_eq!(ends("cd src && ls"), [work.join("src")]);
        assert_eq!(ends("(cd src && ls)"), std::slice::from_ref(&work));
        assert_eq!(ends("ls && cd src").len(), 2);
        // From every folder it can be in, the path has to be inside
        assert!(only_reads("cat ../a.txt", &[work.join("src")], &at).is_some());
        assert!(only_reads("cat ../a.txt", &[work.join("src"), work.clone()], &at).is_none());
    }
}
