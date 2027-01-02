//! The candidates of one comparison: what one changed against another, and a new candidate made from picked files
//! and hunks of both

use plyfold_store::{NewSession, SessionRecord, SessionStatus};
use plyfold_worktree::Worktree;

use crate::{CoreError, Engine, EngineEvent};

impl Engine {
    pub(crate) fn comparison_worktree(&self, id: &str) -> Result<(SessionRecord, Worktree), CoreError> {
        let record = self.inner.store.get_session(id)?;
        if record.run_group.is_none() || record.side_of.is_some() || record.trashed_at.is_some() {
            return Err(CoreError::NoWorkspace(id.into()));
        }
        Ok((record, self.idle_worktree(id)?))
    }

    pub fn comparison_selection(&self, id: &str) -> Result<plyfold_worktree::combine::Selection, CoreError> {
        let _starting = self.reserve_turn_start(id)?;
        let (_, worktree) = self.comparison_worktree(id)?;
        Ok(plyfold_worktree::combine::selection(&worktree)?)
    }

    /// Two candidates of the same comparison, checked as combine needs them: same comparison, same start, different folders
    fn combine_pair(&self, base_id: &str, source_id: &str) -> Result<(SessionRecord, Worktree, Worktree), CoreError> {
        let (base, base_wt) = self.comparison_worktree(base_id)?;
        let (source, source_wt) = self.comparison_worktree(source_id)?;
        if base.run_group != source.run_group || base_wt.repo != source_wt.repo || base_wt.base != source_wt.base || base_wt.path == source_wt.path {
            return Err(plyfold_worktree::WorktreeError::Op(plyfold_i18n::tr!(
                "同じ比較に含まれ、同じコミットを起点とする、異なる候補を選択してください",
                "Choose different candidates in the same comparison that started from the same commit",
                "请选择同一比较中从同一提交开始的不同候选",
                "Elige distintos candidatos de la misma comparación que hayan partido del mismo commit",
                "Escolha candidatos diferentes na mesma comparação que começaram a partir do mesmo commit",
                "Choisissez des candidats différents d'une même comparaison ayant démarré à partir du même commit",
                "동일한 커밋에서 시작된 동일한 비교에서 다른 후보를 선택합니다.",
                "Выберите разные кандидаты в рамках одного сравнения, которое началось с одного и того же коммита."
            ))
            .into());
        }
        Ok((base, base_wt, source_wt))
    }

    /// What the source candidate changed, file by file and hunk by hunk, against the base candidate
    pub fn compare_candidates(&self, base_id: &str, source_id: &str) -> Result<plyfold_worktree::combine::Comparison, CoreError> {
        let _base_starting = self.reserve_turn_start(base_id)?;
        let _source_starting = self.reserve_turn_start(source_id)?;
        let (_, base_wt, source_wt) = self.combine_pair(base_id, source_id)?;
        Ok(plyfold_worktree::combine::compare(&base_wt, &source_wt)?)
    }

    /// Whether each picked file applies on top of the base candidate, without changing either candidate
    pub fn preview_combine(
        &self,
        base_id: &str,
        source_id: &str,
        source_tree: &str,
        picks: &[plyfold_worktree::combine::Pick],
    ) -> Result<Vec<plyfold_worktree::combine::Outcome>, CoreError> {
        let _base_starting = self.reserve_turn_start(base_id)?;
        let _source_starting = self.reserve_turn_start(source_id)?;
        let (_, base_wt, source_wt) = self.combine_pair(base_id, source_id)?;
        Ok(plyfold_worktree::combine::preview(&base_wt, &source_wt, source_tree, picks)?)
    }

    pub fn comparison_revision(&self, id: &str) -> Result<String, CoreError> {
        let (_, wt) = self.comparison_worktree(id)?;
        let revision = plyfold_worktree::candidate_revision(&wt)?;
        self.comparison_worktree(id)?;
        Ok(revision)
    }

    /// Create a new comparison candidate from selected files, leaving both source candidates intact.
    pub fn combine_comparison(&self, base_id: &str, source_id: &str, source_tree: &str, paths: &[String]) -> Result<SessionRecord, CoreError> {
        let picks: Vec<plyfold_worktree::combine::Pick> =
            paths.iter().map(|path| plyfold_worktree::combine::Pick { path: path.clone(), hunks: None }).collect();
        self.combine_picks(base_id, source_id, source_tree, &picks)
    }

    /// Create a new comparison candidate from selected files and hunks, leaving both source candidates intact.
    pub fn combine_picks(
        &self,
        base_id: &str,
        source_id: &str,
        source_tree: &str,
        picks: &[plyfold_worktree::combine::Pick],
    ) -> Result<SessionRecord, CoreError> {
        let _base_starting = self.reserve_turn_start(base_id)?;
        let _source_starting = self.reserve_turn_start(source_id)?;
        let (base, base_wt, source_wt) = self.combine_pair(base_id, source_id)?;
        let inner = &self.inner;
        let rec = inner.store.create_session(NewSession {
            title: plyfold_i18n::tr!(
                "組み合わせた候補",
                "Combined candidate",
                "组合候选",
                "Candidato combinado",
                "Candidato combinado",
                "Candidat combiné",
                "혼합 후보",
                "Совместимый кандидат"
            ),
            profile: base.profile,
            agent: base.agent,
            ..Default::default()
        })?;
        let wt = match inner.worktrees.create(&base_wt.repo, &rec.id, Some(&base_wt.base)) {
            Ok(wt) => wt,
            Err(error) => {
                inner.store.delete_session(&rec.id)?;
                return Err(error.into());
            }
        };
        let prepare = || -> Result<SessionRecord, CoreError> {
            plyfold_worktree::combine::apply_picks(&base_wt, &source_wt, source_tree, picks, &wt)?;
            inner.store.set_workspace(&rec.id, Some(&wt.repo.display().to_string()), Some(&wt.path.display().to_string()), Some(&wt.branch), Some(&wt.base))?;
            inner.store.set_base_branch(&rec.id, base_wt.base_branch.as_deref())?;
            inner.store.set_run_group(&rec.id, base.run_group.as_deref())?;
            inner.store.set_status(&rec.id, SessionStatus::Closed)?;
            Ok(inner.store.get_session(&rec.id)?)
        };
        match prepare() {
            Ok(record) => {
                inner.emit(EngineEvent::SessionCreated { session: record.clone() });
                Ok(record)
            }
            Err(error) => {
                inner.store.delete_session(&rec.id)?;
                if let Err(cleanup) = inner.worktrees.remove_forced(&wt) {
                    let path = wt.path.display();
                    return Err(plyfold_worktree::WorktreeError::Op(plyfold_i18n::tr!(
                        "{error}\n一時 worktree {path} を削除できませんでした: {cleanup}",
                        "{error}\nCould not remove the temporary worktree {path}: {cleanup}",
                        "{error}\n无法移除临时 worktree {path}：{cleanup}",
                        "{error}\nNo se pudo eliminar el worktree temporal {path}: {cleanup}",
                        "{error}\nNão foi possível remover o worktree temporário {path}: {cleanup}",
                        "{error}\nImpossible de supprimer le worktree temporaire {path} : {cleanup}",
                        "{error}\n임시 worktree {path}을 삭제할 수 없습니다: {cleanup}",
                        "{error}\nНе удалось удалить временный worktree {path}: {cleanup}"
                    ))
                    .into());
                }
                Err(error)
            }
        }
    }
}
