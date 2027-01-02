use plyfold_profile::DailyLimit;
use plyfold_store::{Store, UsageEvent};

use crate::{CoreError, usage};

pub(crate) struct DailyUsage {
    since: i64,
    events: Vec<UsageEvent>,
}

impl DailyUsage {
    pub(crate) fn read(store: &Store) -> Result<Self, CoreError> {
        let since = jiff::Zoned::now().start_of_day()?.timestamp().as_millisecond();
        Ok(Self { since, events: store.daily_usage_events(since)? })
    }

    /// An agent may report tokens, costs, both, or neither.
    pub(crate) fn exceeded(&self, profile: &str, limit: &DailyLimit) -> Option<CoreError> {
        let currency = limit.cost.as_ref().map(|cost| cost.currency.as_str());
        let usage = usage::summarize_with_currency(&self.events, self.since, currency).into_iter().find(|row| row.profile == profile)?;
        let tokens_used = usage.input.unwrap_or(0).saturating_add(usage.output.unwrap_or(0));
        if let Some(tokens) = limit.tokens.filter(|tokens| tokens_used >= *tokens) {
            return Some(CoreError::DailyLimit(plyfold_i18n::tr!(
                "{profile} は日次トークン上限（{tokens}）に達しました。翌日に再試行するか、プロファイルで上限を変更してください",
                "{profile} reached its daily limit of {tokens} tokens. Try again tomorrow or change the limit in Profiles",
                "{profile} 已达到每日 {tokens} 个令牌的上限。请明天重试，或在配置文件中更改上限",
                "{profile} alcanzó su límite diario de {tokens} tokens. Inténtalo de nuevo mañana o cambia el límite en Perfiles",
                "{profile} atingiu seu limite diário de {tokens} tokens. Tente novamente amanhã ou altere o limite em Perfis",
                "{profile} a atteint sa limite quotidienne de {tokens} tokens. Réessayez demain ou modifiez la limite dans Profils",
                "{profile}의 일일 한도({tokens} 토큰)에 도달했습니다. 내일 다시 시도하거나 프로필에서 한도를 변경하세요",
                "Профиль {profile} достиг дневного лимита токенов ({tokens}). Повторите попытку завтра или измените лимит в настройках профиля"
            )));
        }
        if let Some(cost) = &limit.cost
            && usage.cost.is_some_and(|used| used >= cost.amount || (used > 0.0 && used.next_up() >= cost.amount))
        {
            let (amount, currency) = (cost.amount, &cost.currency);
            return Some(CoreError::DailyLimit(plyfold_i18n::tr!(
                "{profile} は日次コスト上限（{currency} {amount}）に達しました。翌日に再試行するか、プロファイルで上限を変更してください",
                "{profile} reached its daily cost limit of {currency} {amount}. Try again tomorrow or change the limit in Profiles",
                "{profile} 已达到每日费用上限 {currency} {amount}。请明天重试，或在配置文件中更改上限",
                "{profile} alcanzó su límite diario de costo de {currency} {amount}. Inténtalo de nuevo mañana o cambia el límite en Perfiles",
                "{profile} atingiu seu limite diário de custo de {currency} {amount}. Tente novamente amanhã ou altere o limite em Perfis",
                "{profile} a atteint sa limite de coût quotidienne de {currency} {amount}. Réessayez demain ou modifiez la limite dans Profils",
                "{profile}의 일일 비용 한도({currency} {amount})에 도달했습니다. 내일 다시 시도하거나 프로필에서 한도를 변경하세요",
                "Профиль {profile} достиг дневного лимита расходов ({currency} {amount}). Повторите попытку завтра или измените лимит в настройках профиля"
            )));
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use plyfold_profile::DailyCostLimit;
    use plyfold_store::EventKind;
    use serde_json::json;

    use super::*;

    #[test]
    fn cost_limits_use_the_selected_currency_and_the_delta_since_midnight() {
        let cost = |ts, amount, currency| UsageEvent {
            session_id: "s".into(),
            profile: "work".into(),
            agent: "mock".into(),
            ts,
            kind: EventKind::FrameIn,
            payload: json!({"params": {"update": {"sessionUpdate": "usage_update", "cost": {"amount": amount, "currency": currency}}}}).to_string(),
        };
        let daily = DailyUsage { since: 100, events: vec![cost(99, 2.0, "USD"), cost(100, 2.5, "USD"), cost(101, 50.0, "JPY")] };
        let limit = |amount, currency: &str| DailyLimit { tokens: None, cost: Some(DailyCostLimit { amount, currency: currency.into() }) };
        assert!(daily.exceeded("work", &limit(0.5, "USD")).is_some());
        assert!(daily.exceeded("work", &limit(0.51, "USD")).is_none());
        assert!(daily.exceeded("work", &limit(50.0, "JPY")).is_some());
        assert!(daily.exceeded("work", &limit(1.0, "EUR")).is_none());
    }
}
