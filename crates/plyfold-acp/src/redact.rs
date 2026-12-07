use std::borrow::Cow;

use aho_corasick::{AhoCorasick, MatchKind};

/// Masks secret values such as keys before they reach the logs
#[derive(Debug, Clone, Default)]
pub struct Redactor {
    matcher: Option<AhoCorasick>,
}

impl Redactor {
    pub fn new(secrets: Vec<String>) -> Self {
        // Skip values that are too short; they cause too many false matches
        let mut secrets: Vec<String> = secrets.into_iter().filter(|s| s.len() >= 8).collect();
        if secrets.is_empty() {
            return Self { matcher: None };
        }
        // Replace longest first, in case one secret contains another
        secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
        secrets.dedup();
        let matcher = AhoCorasick::builder().match_kind(MatchKind::LeftmostLongest).build(&secrets).ok();
        Self { matcher }
    }

    pub fn redact<'a>(&self, s: &'a str) -> Cow<'a, str> {
        let Some(matcher) = &self.matcher else {
            return Cow::Borrowed(s);
        };
        let mut matches = matcher.find_iter(s);
        let Some(first) = matches.next() else {
            return Cow::Borrowed(s);
        };
        let mut out = String::with_capacity(s.len());
        out.push_str(&s[..first.start()]);
        out.push_str("***");
        let mut last = first.end();
        for m in matches {
            out.push_str(&s[last..m.start()]);
            out.push_str("***");
            last = m.end();
        }
        out.push_str(&s[last..]);
        Cow::Owned(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_longest_first_and_skips_short() {
        let r = Redactor::new(vec!["sk-abcdef".into(), "sk-abcdef-0123456789".into(), "abc".into()]);
        assert_eq!(r.redact("key=sk-abcdef-0123456789 other=sk-abcdef abc"), "key=*** other=*** abc");
    }

    #[test]
    fn borrows_when_empty_or_unmatched() {
        let empty = Redactor::new(vec!["short".into()]);
        assert!(matches!(empty.redact("plain message"), Cow::Borrowed("plain message")));

        let r = Redactor::new(vec!["sk-secret-123456".into()]);
        assert!(matches!(r.redact("plain message"), Cow::Borrowed("plain message")));
    }
}
