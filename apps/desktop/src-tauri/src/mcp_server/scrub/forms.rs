//! The forms of a password or key in a text (MRK-289). This is
//! `packages/ai/src/secret-forms.ts` in Rust, function by function: a change goes
//! in both, with a case in `secret-forms.vectors.json`, which both sides read.
//! The reasons for each rule are there.

use super::{expression, js_space};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::LazyLock;

fn all(patterns: &[&str]) -> Vec<Regex> {
    patterns.iter().map(|pattern| expression(pattern)).collect()
}

const MARKS: &[&str] = &[
    r"sk-[A-Za-z0-9_-]{16,}(?-u:\b)",
    r"gh[pousr]_[A-Za-z0-9]{20,}",
    r"github_pat_[A-Za-z0-9_]{20,}",
    r"gl(?:pat|oas|dt|rtr?|cbt|jsrt|ptt|ft|imt|agent|wt|soat|ffct|hcat)-[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]+)*(?-u:\b)",
    r"[sr]k_(?:org_)?(?:live|test)_[A-Za-z0-9]{10,}",
    r"whsec_[A-Za-z0-9+/]{16,}={0,2}",
    r"npm_[A-Za-z0-9]{30,}",
    r"x(?:ox[abeprs]|app|wfp)-[A-Za-z0-9-]{10,}(?-u:\b)",
    r"AIza[A-Za-z0-9_-]{30,}(?-u:\b)",
    r"GOCSPX-[A-Za-z0-9_-]{20,}(?-u:\b)",
    r"A[KS]IA[0-9A-Z]{16}(?-u:\b)",
    r"hf_(?:oauth_)?[A-Za-z0-9]{30,}",
    r"SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?-u:\b)",
    r"pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{16,}(?-u:\b)",
    r"do[opr]_v1_[a-f0-9]{64}",
    r"shp(?:at|ca|pa|ss)_[a-fA-F0-9]{32,}",
    r"lin_api_[A-Za-z0-9]{30,}",
    r"ntn_[A-Za-z0-9]{40,}",
    r"(?:ghs_[0-9]+_)?eyJ[A-Za-z0-9_-]{8,512}(?:\.[A-Za-z0-9_-]*){1,3}\.[A-Za-z0-9_-]{8,}(?-u:\b)",
];
static MARKED: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    MARKS
        .iter()
        .map(|mark| {
            expression(&format!(
                r"(?:(?-u:\b)|_|\\[nrtbfv]|\\u[0-9a-fA-F]{{4}})({mark})"
            ))
        })
        .collect()
});
/// What is before the `(` of a call or of a test.
static BEFORE_CODE: LazyLock<Regex> = LazyLock::new(|| {
    expression(
        r"(?:[A-Za-z0-9_$\])]|(?-u:\b)(?:if|elif|while|for|switch|catch|return|await)[ \t]{1,8})$",
    )
});
static MARKED_ALONE: LazyLock<Regex> =
    LazyLock::new(|| expression(&format!("^(?:{})$", MARKS.join("|"))));

static MARKER: LazyLock<Regex> =
    LazyLock::new(|| expression(r"\[secret(?:-(?:[a-z0-9]{6,8}-)?[0-9]+)?\]"));

/// How many kinds of keys with a mark there are.
pub(super) const MARK_COUNT: usize = MARKS.len();

/// The keys with one of the `MARKS`.
pub(super) fn marked_in(text: &str, mark: usize) -> Vec<Range<usize>> {
    MARKED[mark]
        .captures_iter(text)
        .filter_map(|found| found.get(1).map(|key| key.range()))
        .collect()
}

/// The password of each address, and nothing else of it.
pub(super) fn address_passwords_in(text: &str) -> Vec<Range<usize>> {
    static ADDRESS: LazyLock<Regex> =
        LazyLock::new(|| expression(r#"://[^\s:@/?#"'`<>\\]{0,256}:([^\s/?#"'`<>\\]{1,256})@"#));
    static WORD: LazyLock<Regex> = LazyLock::new(|| {
        expression(r"(?i)^(?:pass|password|passwd|pwd|pw|senha|contrase(?:n|ñ)a)$")
    });
    ADDRESS
        .captures_iter(text)
        .filter_map(|found| found.get(1))
        .filter(|found| {
            let password = found.as_str();
            !is_stand_in(password) && !WORD.is_match(password) && !is_only_markers(password)
        })
        .map(|found| found.range())
        .collect()
}

fn has_marker(value: &str) -> bool {
    MARKER.is_match(value)
}
fn is_only_markers(value: &str) -> bool {
    has_marker(value)
        && !MARKER
            .replace_all(value, "")
            .contains(|c: char| c.is_ascii_alphanumeric())
}
fn is_around_marker(value: &str) -> bool {
    static CHAIN: LazyLock<Regex> =
        LazyLock::new(|| expression(r#"://|[:=]\\*["']?\[secret|[,;)}\]].*[=:(]"#));
    !CHAIN.is_match(value)
}

fn is_stand_in(value: &str) -> bool {
    static FORMS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        all(&[
            r"\$\{|\{\{|\$\(|<%|#\{|%\(",
            r"^<.*>$|^\{[^{}]*\}$|^\[[^\]]*\]$|^%[A-Za-z0-9_]+%$|^\$(?:[A-Z_][A-Z0-9_]*|[A-Za-z_]+)$",
            r"\*\*\*|••|^(?:\.\.\.|…)|(?:\.\.\.|…)$|^[xX*•.#?_-]+$",
            r"^(?:process\.env|import\.meta\.env|os\.environ|Deno\.env|Bun\.env)(?-u:\b)",
            r"^[A-Z]+(?:_[A-Z]+)+$",
            r"(?i-u:^(?:your|insert|enter|replace|paste|put)[_-][A-Za-z_-]+$|^your(?:api|access|secret|password|token|key)[a-z]*$)",
            r"(?i-u:^change[_-]?(?:me|this|it)$|^(?:placeholder|redacted|undefined)$)",
        ])
    });
    FORMS.iter().any(|form| form.is_match(value))
}

fn is_ordinary(value: &str) -> bool {
    static FORMS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        all(&[
            r"://",
            r"^(?:\.{1,2}|~)?(?:/[a-z0-9_.@-]+)+/?$",
            r"^[A-Za-z0-9_.@-]+(?:/[A-Za-z0-9_.@-]+)*\.[a-z][a-z0-9]{1,4}$",
            r"^[\^~<>=v]*[0-9]+(?:\.[0-9x]+)+(?:[-+][A-Za-z0-9.-]+)?$",
            r"^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T_][0-9:.]+(?:Z|[+-][0-9:]+)?)?$",
            r"^#[0-9a-fA-F]{3,8}$",
            r"^[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$",
        ])
    });
    FORMS.iter().any(|form| form.is_match(value))
}

const FIRST_NAMES: &str = "api[_-]?key|secret|token|password";
const NAMES: &str = "api[_-]?key|secret|token|password|secret[_-]?access[_-]?key|secret[_-]?key(?:[_-]?base)?|private[_-]?key|passwd|pwd";
/// The keys of a cloud: names of a secret in the text of a connection only.
const CLOUD_NAMES: &str = "accountkey|sharedaccesskey";
static CLOUD_NAME: LazyLock<Regex> =
    LazyLock::new(|| expression(&format!("(?i-u:{CLOUD_NAMES})$")));
static PASSWORD_NAME: LazyLock<Regex> =
    LazyLock::new(|| expression(r"(?i-u:password|passwd|pwd)$"));
static ENDS_AS_NAME: LazyLock<Regex> =
    LazyLock::new(|| expression(&format!("(?i-u:{NAMES}|key)$")));
static CODE_START: LazyLock<Regex> = LazyLock::new(|| {
    expression(
        r"^[&*!]*[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|\?\.|::|->)[A-Za-z0-9_$]+)*[!?]?\.?[(\[<{]",
    )
});

const TODAY_LENGTH: usize = 12;
const LENGTH: usize = 8;
const LONGEST: usize = 256;
/// Shorter than this, a value alone has to be a whole word.
const GLUED_LENGTH: usize = 12;

fn plain_name(name: &str) -> String {
    name.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect()
}
fn has_letter(value: &str) -> bool {
    value.contains(|c: char| c.is_ascii_alphabetic())
}
fn has_digit(value: &str) -> bool {
    value.contains(|c: char| c.is_ascii_digit())
}
fn is_lower_word(value: &str) -> bool {
    !value.is_empty() && value.chars().all(|c| c.is_ascii_lowercase())
}

/// Whether a value that has a name before it is a password, and not a word.
fn is_password(value: &str, name: &str, quoted: bool) -> bool {
    static WORDS_NAME: LazyLock<Regex> =
        LazyLock::new(|| expression(r"(?i-u:secret|password|passwd|pwd)$"));
    // `pwd` is also the folder of now.
    static FOLDER_NAME: LazyLock<Regex> = LazyLock::new(|| expression(r"(?i-u:pwd)$"));
    static FOLDER: LazyLock<Regex> = LazyLock::new(|| expression(r"^(?:[/~.]|[A-Za-z]:[\\/])"));
    static CAPITALS: LazyLock<Regex> = LazyLock::new(|| expression(r"^[A-Z0-9_]+$"));
    static SIGN_INSIDE: LazyLock<Regex> =
        LazyLock::new(|| expression(r"[A-Za-z][!@#$%^&*][A-Za-z]"));
    static WORDS: LazyLock<Regex> = LazyLock::new(|| expression(r"^[a-z]+(?:[_-][a-z]+)*$"));
    static CAPITAL_INSIDE: LazyLock<Regex> =
        LazyLock::new(|| expression(r"^[A-Za-z]+[A-Z][A-Za-z]*$"));
    let length = value.chars().count();
    if is_stand_in(value) || is_ordinary(value) || length < LENGTH {
        return false;
    }
    if FOLDER_NAME.is_match(name) && FOLDER.is_match(value) {
        return false;
    }
    let (letter, digit) = (has_letter(value), has_digit(value));
    if letter && digit {
        return true;
    }
    let words = WORDS_NAME.is_match(name) && plain_name(value) != plain_name(name);
    if !quoted {
        if is_lower_word(value) {
            return words && CAPITALS.is_match(name);
        }
        return !value.contains(['(', ')', '[', ']', '{', '}', '|', '<', '>', '='])
            && (SIGN_INSIDE.is_match(value)
                || (letter && PASSWORD_NAME.is_match(name) && has_sign_at_edge(value)));
    }
    if digit {
        return true;
    }
    if !letter || value.contains(|c: char| !(' '..='~').contains(&c)) {
        return false;
    }
    if value.contains([
        '!', '@', '#', '$', '%', '^', '&', '*', '+', '=', '~', '?', '|',
    ]) {
        return true;
    }
    if !words || (ENDS_AS_NAME.is_match(value) && (length < TODAY_LENGTH || !is_lower_word(value)))
    {
        return false;
    }
    WORDS.is_match(value) || (length >= TODAY_LENGTH && CAPITAL_INSIDE.is_match(value))
}

fn has_sign_at_edge(value: &str) -> bool {
    static TAG: LazyLock<Regex> =
        LazyLock::new(|| expression(r"^[!$&]+[A-Za-z_][A-Za-z0-9_.:?-]*$"));
    static AT_START: LazyLock<Regex> = LazyLock::new(|| expression(r"^[!@#$%^&]+[A-Za-z0-9]"));
    static CODE: LazyLock<Regex> = LazyLock::new(|| expression(r"[a-z][A-Z]|\."));
    if TAG.is_match(value) {
        return false;
    }
    if AT_START.is_match(value) {
        return true;
    }
    let word = value.trim_end_matches(['!', '@', '#', '$', '%', '^', '&']);
    word != value && !CODE.is_match(word) && !ENDS_AS_NAME.is_match(word)
}

/// The value of a password in the text of a connection.
fn is_connection_password(value: &str) -> bool {
    if is_stand_in(value)
        || value.chars().count() < LENGTH
        || !value.contains(|c: char| c.is_ascii_alphanumeric())
    {
        return false;
    }
    let is_name = value.chars().all(|c| c.is_ascii_alphabetic() || c == '_');
    !(is_name && ENDS_AS_NAME.is_match(value))
        && !(CODE_START.is_match(value) && value.ends_with(')'))
}

/// Whether a value is hidden also with no name before it.
fn is_distinctive(value: &str) -> bool {
    static JOINED_WORDS: LazyLock<Regex> =
        LazyLock::new(|| expression(r"^(?:[A-Z]?[a-z]{2,}|[A-Z]+|[0-9]+)+$"));
    static SIGN_INSIDE: LazyLock<Regex> =
        LazyLock::new(|| expression(r"[A-Za-z][!@#$%^&?][A-Za-z]"));
    if MARKED_ALONE.is_match(value) {
        return true;
    }
    let length = value.chars().count();
    if length < LENGTH || is_stand_in(value) || is_ordinary(value) || !has_letter(value) {
        return false;
    }
    let digit = has_digit(value);
    let cases = value.contains(|c: char| c.is_ascii_lowercase())
        && value.contains(|c: char| c.is_ascii_uppercase());
    if value.contains(['!', '@', '#', '$', '%', '^', '&', '?']) && !value.contains(['/', '\\']) {
        return digit || (cases && SIGN_INSIDE.is_match(value));
    }
    if length < TODAY_LENGTH && !(digit && cases && !JOINED_WORDS.is_match(value)) {
        return false;
    }
    value
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|part| part.len() >= LENGTH && has_digit(part) && has_letter(part))
}

/// What of a text is hidden, and where the value in it is.
pub(super) struct Named {
    pub(super) hidden: Range<usize>,
    pub(super) value: Range<usize>,
}

/// What is known of a value before it is read.
struct Before<'a> {
    name: &'a str,
    /// Where the secret starts, when the name is a part of it.
    start: usize,
    /// One of the names alone, with no quotes: the narrow form.
    plain: bool,
    same_line: bool,
    /// `=>` or `:=`.
    long_sign: bool,
    query: bool,
    /// In the text of a connection, where `;` starts the next name.
    connection: bool,
    /// `(DB_PASSWORD=…)` in brackets, not a call (`read(…`) nor a test (`if (…`).
    paren: bool,
}

/// Where the names of a connection are in the line of a value. Each line is read
/// once, however many values it has.
struct ConnectionLine<'a> {
    text: &'a str,
    end: Option<usize>,
    first: usize,
    /// The last one that has a `;` before it.
    last: Option<usize>,
}
impl<'a> ConnectionLine<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text,
            end: None,
            first: usize::MAX,
            last: None,
        }
    }
    fn has(&mut self, from: usize, at: usize) -> bool {
        if self.end.is_none_or(|end| at > end) {
            self.read(from);
        }
        (self.first < from && self.is_after_semicolon(from))
            || self.last.is_some_and(|last| last > at)
    }
    fn is_after_semicolon(&self, at: usize) -> bool {
        let before = &self.text.as_bytes()[at.saturating_sub(9)..at];
        let spaces = before
            .iter()
            .rev()
            .take_while(|b| matches!(b, b' ' | b'\t'))
            .count();
        spaces <= 8 && before[..before.len() - spaces].last() == Some(&b';')
    }
    fn read(&mut self, from: usize) {
        static NAME: LazyLock<Regex> = LazyLock::new(|| {
            expression(
                r"(?:^|[^A-Za-z0-9_.$-])((?i-u:(?:server|host|database|user) ?name|server|host|database|initial catalog|data ?source|network address|addr(?:ess)?|user(?: ?id)?|uid|port|dsn|driver|provider|accountname|defaultendpointsprotocol|(?:blob)?endpoint|endpointsuffix|sharedaccesskeyname|entitypath))[ \t]{0,8}=",
            )
        });
        let start = self.text[..from].rfind('\n').map_or(0, |at| at + 1);
        let end = self.text[from..]
            .find('\n')
            .map_or(self.text.len(), |at| from + at);
        self.end = Some(end);
        self.first = usize::MAX;
        self.last = None;
        let line = &self.text[start..end];
        for found in NAME.captures_iter(line) {
            let (Some(all), Some(name)) = (found.get(0), found.get(1)) else {
                continue;
            };
            // `==` and `=>` are code.
            if line[all.end()..].starts_with(['=', '>']) {
                continue;
            }
            let at = start + name.start();
            self.first = self.first.min(at);
            if self.is_after_semicolon(at) {
                self.last = Some(at);
            }
        }
    }
}

/// The values that have a name before them.
pub(super) fn named_in(text: &str) -> Vec<Named> {
    static NAMED: LazyLock<Regex> = LazyLock::new(|| {
        expression(&format!(
            r#"((?i-u:{NAMES}|{CLOUD_NAMES}))(\\*["']|`|\*{{1,3}}|_{{1,3}}|~~|==)?(\s*)(=>|[:=|])((?:\*{{1,3}}|_{{1,3}}|~~|==)\s)?(\s*)"#
        ))
    });
    // The first names, which also have the narrow form.
    static FIRST_NAME: LazyLock<Regex> =
        LazyLock::new(|| expression(&format!("^(?i-u:{FIRST_NAMES})$")));
    let mut line = ConnectionLine::new(text);
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(found) = NAMED.captures_at(text, from) {
        let whole = found.get(0).expect("match");
        from = whole.end();
        let word = found.get(1).expect("name").range();
        let closing = found.get(2).map(|quote| quote.as_str());
        let sign = found.get(4).expect("sign").as_str();
        let name_start = whole_name(text, word.start);
        let previous = text.as_bytes()[..word.start].last().copied();
        let bold = found.get(5).is_some();
        let plain = closing.is_none()
            && !bold
            && FIRST_NAME.is_match(&text[word.clone()])
            && (name_start == word.start
                || !previous.is_some_and(|b| b.is_ascii_alphanumeric() || b == b'_'));
        let markdown = closing.is_some_and(|quote| quote.ends_with(['*', '`', '_']));
        let name = &text[name_start..word.end];
        let cloud = CLOUD_NAME.is_match(name);
        if closing.is_some_and(|quote| {
            !quote.starts_with(['*', '_']) && !text[..name_start].ends_with(quote)
        }) || (sign == "=>" && closing.is_none())
        {
            continue;
        }
        // `password_` is a name in code: this one needs the mark that opens it.
        let mark = closing.or(found
            .get(5)
            .map(|bold| bold.as_str().trim_end_matches(js_space)));
        if mark.is_some_and(|mark| mark.starts_with('_') && !opens_with(text, word.start, mark)) {
            continue;
        }
        let line_break = |at: usize| {
            found.get(at).is_some_and(|space| {
                space
                    .as_str()
                    .contains(['\n', '\r', '\u{2028}', '\u{2029}'])
            })
        };
        let same_line = !line_break(3) && !line_break(5) && !line_break(6);
        // `==Password:==` has the mark after the sign, and the bold group
        // takes it. `Password: ==hunter2x9==` is judged in `read_value`.
        if (markdown || bold) && !matches!(sign, ":" | "|") {
            continue;
        }
        if sign == "|" {
            if same_line && !cloud {
                if let Some(value) = read_cell(text, name_start, from, name) {
                    from = from.max(value.end);
                    out.push(Named {
                        hidden: value.clone(),
                        value,
                    });
                }
            }
            continue;
        }
        let query =
            text[..name_start].ends_with(['?', '&']) || text[..name_start].ends_with("&amp;");
        let connection = sign == "="
            && closing.is_none()
            && same_line
            && !query
            && !name.contains('.')
            && (cloud || PASSWORD_NAME.is_match(name))
            && line.has(name_start, from);
        if cloud && !connection {
            continue;
        }
        let before = Before {
            name,
            start: word.start,
            plain,
            same_line,
            long_sign: sign.len() > 1,
            query,
            connection,
            paren: text[..name_start].ends_with('(')
                && !BEFORE_CODE.is_match(last_chars(&text[..name_start - 1], 16)),
        };
        if let Some(named) = read_value(text, from, &before) {
            from = from.max(named.hidden.end);
            out.push(named);
        }
    }
    out
}

/// The value in the cell after the one of the name: `| Password | … |`.
fn read_cell(text: &str, from: usize, at: usize, name: &str) -> Option<Range<usize>> {
    static VARIABLE: LazyLock<Regex> =
        LazyLock::new(|| expression(r"^[A-Z][A-Z0-9]*_[A-Z0-9_]*(?:=|$)"));
    let bytes = text.as_bytes();
    let mut open = from;
    if open > 0 && bytes[open - 1] == b'`' {
        open -= 1;
    } else if open > 0 && matches!(bytes[open - 1], b'*' | b'_' | b'~' | b'=') {
        let mark = bytes[open - 1];
        while from - open < 3 && open > 0 && bytes[open - 1] == mark {
            open -= 1;
        }
    }
    let spaces = bytes[..open]
        .iter()
        .rev()
        .take(9)
        .take_while(|b| matches!(b, b' ' | b'\t'))
        .count();
    if !(1..=8).contains(&spaces) || !bytes[..open - spaces].ends_with(b"|") {
        return None;
    }
    // A row starts with its bar.
    let near = &bytes[from.saturating_sub(256)..from];
    let row = match near.iter().rposition(|b| *b == b'\n') {
        Some(line) => &near[line + 1..],
        None if from <= 256 => near,
        None => return None,
    };
    if row.iter().find(|b| !matches!(b, b' ' | b'\t')) != Some(&b'|')
        || !text[..at].ends_with(js_space)
    {
        return None;
    }
    // A run up to a space, with an escaped sign (`\*`) inside it. A bar is an
    // escape only before a sign of ASCII punctuation, as in CommonMark: a
    // path (`C:\temp\file2`) ends the run at its first bar. The bar after the
    // cell ends it, as before.
    let mut end = at;
    while end < text.len() {
        let c = text[end..].chars().next()?;
        if js_space(c) {
            break;
        }
        if c == '\\'
            && text[end + 1..]
                .chars()
                .next()
                .is_some_and(|next| next.is_ascii_alphanumeric())
        {
            break;
        }
        end += c.len_utf8();
        if c == '\\' && end < text.len() {
            end += text[end..].chars().next()?.len_utf8();
        }
    }
    let rest = &text[end..];
    let spaces_after = rest.chars().take_while(|c| matches!(c, ' ' | '\t')).count();
    if !(1..=64).contains(&spaces_after) || rest.chars().nth(spaces_after) != Some('|') {
        return None;
    }
    let raw = &text[at..end];
    if raw.contains(['|', '"', '\'']) {
        return None;
    }
    let (span, raw) = if raw.len() >= 2 && raw.starts_with('`') && raw.ends_with('`') {
        (at + 1..end - 1, &raw[1..raw.len() - 1])
    } else {
        (at..end, raw)
    };
    if is_only_markers(raw) {
        return None;
    }
    if has_marker(raw) {
        return is_around_marker(raw).then_some(span);
    }
    let value = cell_inner(raw);
    // The name of a variable (`S3_TOKEN`), also with its value, is what a manual has here.
    (!value.contains(['(', ')', '[', ']', '{', '}', '<', '>', '"', '\''])
        && !VARIABLE.is_match(&value)
        && is_password(&value, name, false))
    .then_some(span)
}

/// The part of `value` with no marks of Markdown around it: the same ones before and
/// after, of one kind. None with any other sign.
fn bare_of(value: &str) -> Option<&str> {
    let is_mark = |c| matches!(c, '*' | '_' | '~' | '=');
    let open = &value[..value.len() - value.trim_start_matches(is_mark).len()];
    let bare = value.strip_prefix(open)?.strip_suffix(open)?;
    let one = open.chars().next()?;
    (open.chars().all(|c| c == one) && !bare.is_empty() && !bare.ends_with(is_mark)).then_some(bare)
}

/// The value of a cell with no code around it: backticks and a pair of the same
/// marks (`**`, `~~`, `==`, `***`) taken off, and a sign that was escaped
/// (`\*`) read as itself. A mark on one end only stays, and `is_password`
/// decides.
fn cell_inner(raw: &str) -> String {
    let mut value = raw;
    if value.len() >= 2 && value.starts_with('`') && value.ends_with('`') {
        value = &value[1..value.len() - 1];
    }
    let mut unescaped = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                // Only before ASCII punctuation: `\t` in a path is a bar.
                Some(next) if !next.is_ascii_alphanumeric() => unescaped.push(next),
                Some(next) => {
                    unescaped.push('\\');
                    unescaped.push(next);
                }
                None => unescaped.push('\\'),
            }
        } else {
            unescaped.push(c);
        }
    }
    let open: String = unescaped
        .chars()
        .take_while(|c| matches!(c, '*' | '_' | '~' | '='))
        .collect();
    let close: String = unescaped
        .chars()
        .rev()
        .take_while(|c| matches!(c, '*' | '_' | '~' | '='))
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    if !open.is_empty()
        && open == close
        && open.chars().all(|c| c == open.chars().next().unwrap())
        && unescaped.len() > open.len() + close.len()
    {
        unescaped[open.len()..unescaped.len() - close.len()].to_owned()
    } else {
        unescaped
    }
}

/// The value at `at`, when its name and sign are at the end of an earlier line.
pub(super) fn value_after_line(text: &str, at: usize) -> Option<Named> {
    let before = Before {
        name: "",
        start: at,
        plain: true,
        same_line: false,
        long_sign: false,
        query: false,
        connection: false,
        paren: false,
    };
    read_value(text, at, &before)
}

/// Whether a value with a name before it stands for a secret, and is none.
pub(super) fn stands_in(value: &str) -> bool {
    is_stand_in(value)
}

/// Where the name starts, with what is glued before it (`DB_PASSWORD`).
fn whole_name(text: &str, at: usize) -> usize {
    static ESCAPE: LazyLock<Regex> = LazyLock::new(|| expression(r"^(?:[nrtbfv]|u[0-9a-fA-F]{4})"));
    let bytes = text.as_bytes();
    let mut from = at;
    while from > 0
        && at - from < 64
        && (bytes[from - 1].is_ascii_alphanumeric()
            || matches!(bytes[from - 1], b'_' | b'.' | b'-'))
    {
        from -= 1;
    }
    if from > 0 && bytes[from - 1] == b'\\' {
        // Only ASCII is between `from` and `at`.
        if let Some(escape) = ESCAPE.find(&text[from..at.min(from + 5)]) {
            from += escape.end();
        }
    }
    from
}

/// The end of a text, with `count` characters at most.
fn last_chars(text: &str, count: usize) -> &str {
    let start = text.char_indices().rev().take(count).last();
    &text[start.map_or(text.len(), |(index, _)| index)..]
}

/// Whether bold or italic with `_` starts before the name at `at`, in the same words.
/// The words can have a letter with an accent, a slash or a comma in them. A run
/// of `_` opens only with no letter, digit or `_` before it and no space after
/// it; it closes only when one is open, so a closing mark never counts as an
/// opening one (`foo_ password_:`). The limit of 64 counts characters.
fn opens_with(text: &str, at: usize, underscores: &str) -> bool {
    let mut from = at;
    for (index, c) in text[..at].char_indices().rev().take(64) {
        if !(c.is_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-' | '/' | ',')) {
            break;
        }
        from = index;
    }
    let slice = &text[from..at];
    let word = |char: Option<char>| char.is_some_and(|c| c.is_alphanumeric() || c == '_');
    let mut open = false;
    let mut i = 0;
    while i < slice.len() {
        if slice.as_bytes()[i] != b'_' {
            i += 1;
            continue;
        }
        let mut end = i;
        while end < slice.len() && slice.as_bytes()[end] == b'_' {
            end += 1;
        }
        let before = slice[..i].chars().next_back();
        let after = slice[end..].chars().next();
        // Inside a word it is no mark: the name can be the end of one (`_DB_PASSWORD_:`).
        let is_in_word = word(before) && (after.is_none() || word(after));
        if end - i == underscores.len() && !is_in_word {
            if !open && !word(before) && after != Some(' ') {
                open = true;
            } else if open {
                open = false;
            }
        }
        i = end;
    }
    open
}

struct Quoted {
    end: usize,
    closed: bool,
    space: bool,
}

/// Where a text in quotes ends. `bars` are the ones before its opening quote.
fn read_quoted(text: &str, at: usize, quote: char, bars: usize) -> Quoted {
    let mut run = 0;
    for (offset, c) in text[at..].char_indices() {
        let i = at + offset;
        if c == '\\' {
            run += 1;
            continue;
        }
        if c == quote && run % (2 * (bars + 1)) == bars {
            return Quoted {
                end: i - bars,
                closed: true,
                space: false,
            };
        }
        if js_space(c) {
            return Quoted {
                end: i,
                closed: false,
                space: true,
            };
        }
        if run % 2 == 1 && matches!(c, 'n' | 'r' | 't') {
            return Quoted {
                end: i - 1,
                closed: false,
                space: true,
            };
        }
        run = 0;
    }
    Quoted {
        end: text.len(),
        closed: false,
        space: false,
    }
}

/// How many bytes of the narrow form (`today`) the text starts with.
fn today_length(text: &str) -> usize {
    text.bytes()
        .take_while(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'-')
        })
        .count()
}

fn read_value(text: &str, at: usize, before: &Before) -> Option<Named> {
    static OPENING: LazyLock<Regex> = LazyLock::new(|| expression(r#"^(\\{0,14})(["'`])"#));
    static CUT: LazyLock<Regex> =
        LazyLock::new(|| expression(r"(?:<(?:/|br)|&[A-Za-z0-9_.-]+=).*$"));
    static CODE_AFTER: LazyLock<Regex> =
        LazyLock::new(|| expression(r"[,;)}\]].*[=:(]|===|=>|&&|\|\|"));
    static TYPE_NAME: LazyLock<Regex> =
        LazyLock::new(|| expression(r"^[A-Z][a-z]+(?:[A-Z][a-z]+)+$"));
    static IDENTIFIER: LazyLock<Regex> =
        LazyLock::new(|| expression(r"^[A-Za-z_$][A-Za-z0-9_$.]*$"));
    let rest = &text[at..];
    let alone = |value: Range<usize>| {
        Some(Named {
            hidden: value.clone(),
            value,
        })
    };
    // `password = "…"` was always one secret with its name, and stays so.
    let whole = |start: usize, end: usize| {
        let quote = text[end..].starts_with(['"', '\'']);
        Some(Named {
            hidden: before.start..end + usize::from(quote),
            value: start..end,
        })
    };

    if let Some(opening) = OPENING.captures(rest) {
        let start = at + opening[0].len();
        let bars = opening[1].len();
        let quote = opening[2].chars().next()?;
        let Quoted { end, closed, space } = read_quoted(text, start, quote, bars);
        let value = &text[start..end];
        let narrow = today_length(value);
        if before.plain
            && bars == 0
            && quote != '`'
            && !before.long_sign
            && narrow >= TODAY_LENGTH
            && narrow == value.len()
        {
            if closed {
                return if is_stand_in(value) {
                    None
                } else {
                    whole(start, end)
                };
            }
            if space {
                return if has_digit(value) && !is_stand_in(value) {
                    whole(start, end)
                } else {
                    None
                };
            }
        }
        if space || !before.same_line || is_only_markers(value) {
            return None;
        }
        if has_marker(value) {
            return if is_around_marker(value) {
                alone(start..end)
            } else {
                None
            };
        }
        return if is_password(value, before.name, closed) {
            alone(start..end)
        } else {
            None
        };
    }
    // `Password: ==hunter2x9==` is a value between marks, not a comparison:
    // only a pair of `=` followed by a value counts, the rest is a sign left over.
    let marked = rest.as_bytes().starts_with(b"==")
        && !rest.as_bytes().get(2).is_some_and(|c| js_space(*c as char));
    if before.long_sign || rest.starts_with(['>', ':']) || (rest.starts_with('=') && !marked) {
        return None;
    }

    if before.connection {
        static TAG: LazyLock<Regex> = LazyLock::new(|| expression(r"<(?:/|br).*$"));
        // ODBC has a value with signs in braces.
        let start = at + usize::from(rest.starts_with('{'));
        let last = if start > at { '}' } else { ';' };
        let mut units = 0;
        let mut end = start;
        for c in text[start..].chars() {
            units += c.len_utf16();
            if units > 1024 || js_space(c) || matches!(c, '"' | '\'' | '`' | '\\') || c == last {
                break;
            }
            end += c.len_utf8();
        }
        let value = &text[start..end];
        let value = TAG.find(value).map_or(value, |tag| &value[..tag.start()]);
        if is_only_markers(value) {
            return None;
        }
        if has_marker(value) {
            return if is_around_marker(value) {
                alone(start..start + value.len())
            } else {
                None
            };
        }
        if is_connection_password(value) {
            let narrow = today_length(rest);
            return if before.plain && narrow >= TODAY_LENGTH && narrow >= value.len() {
                whole(at, at + narrow)
            } else {
                alone(start..start + value.len())
            };
        }
    }

    let mut units = 0;
    let mut end = 0;
    for c in rest.chars() {
        if units > LONGEST
            || js_space(c)
            || matches!(c, '"' | '\'' | '`' | '\\')
            || (before.query && matches!(c, '&' | '#'))
            || (before.connection && c == ';')
        {
            break;
        }
        units += c.len_utf16();
        end += c.len_utf8();
    }
    let run = CUT
        .find(&rest[..end])
        .map_or(&rest[..end], |cut| &rest[..cut.start()]);
    let long = run.encode_utf16().count() > LONGEST;
    if !long && (is_stand_in(run) || CODE_START.is_match(run)) {
        return None;
    }
    let narrow = today_length(rest);
    let mut value = if long { "" } else { run };
    // A `>` ends a value only when a `<` before the name, in the same line,
    // is still open, and only one `>`. A password that ends in `>` keeps it.
    if value.ends_with('>') {
        let line = &text[text[..before.start].rfind('\n').map_or(0, |at| at + 1)..before.start];
        if line
            .rfind('<')
            .is_some_and(|open| line.rfind('>').is_none_or(|gt| open > gt))
        {
            value = &value[..value.len() - 1];
        }
    }
    while value.ends_with([',', ';', '.', ':'])
        || (value.ends_with([')', ']', '}']) && !value.contains(['(', '[', '{']))
    {
        value = &value[..value.len() - 1];
    }
    if is_stand_in(value) {
        return None;
    }
    let next = rest[value.len()..]
        .char_indices()
        .take(9)
        .find(|(_, c)| !js_space(*c))
        .map(|(_, c)| c)
        .filter(|c| matches!(c, ';' | ',' | ')' | '|' | '='));
    if TYPE_NAME.is_match(value) && next.is_some() {
        return None;
    }
    if before.plain && narrow >= TODAY_LENGTH && narrow >= value.len() {
        return whole(at, at + narrow);
    }
    if before.same_line && !is_only_markers(value) {
        let found = at..at + value.len();
        if has_marker(value) {
            return if is_around_marker(value) {
                alone(found)
            } else {
                None
            };
        }
        // `(DB_PASSWORD=…)` is an assignment in brackets, not a call.
        let code = CODE_AFTER.is_match(value)
            || matches!(next, Some(';' | ')'))
                && IDENTIFIER.is_match(value)
                && !(before.paren && next == Some(')'));
        // Between `==` and `==`, the marks are not part of the value.
        let judged = if value.starts_with("==") && value.ends_with("==") && value.len() > 4 {
            &value[2..value.len() - 2]
        } else {
            value
        };
        if !code && is_password(judged, before.name, false) {
            return alone(found);
        }
    }
    if before.plain && narrow >= TODAY_LENGTH {
        whole(at, at + narrow)
    } else {
        None
    }
}

/// In a line that stops anywhere, what can be the start of a secret at its end.
pub(super) fn cut_secret(text: &str) -> Option<Range<usize>> {
    static TAILS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        let named = format!(
            r#"(?i-u:{NAMES}|{CLOUD_NAMES})(?:\\*["']|`|\*{{1,3}}|_{{1,3}}|~~|==)?\s*(?:=>|:=|[:=|])(?:(?:\*{{1,3}}|_{{1,3}}|~~|==)\s)?\s*(?:\\*["'`])?([^\s\x{{85}}"'`]+)$"#
        );
        all(&[
            r"(?:(?-u:\b)|_|\\[nrtbfv]|\\u[0-9a-fA-F]{4})((?:github_pat_|gl[a-z]{2,5}-|[sr]k_(?:org_)?(?:live|test)_|whsec_|npm_|x(?:oxe|app|wfp)-|GOCSPX-|ASIA|hf_|SG\.|pypi-|do[opr]_v1_|shp(?:at|ca|pa|ss)_|lin_api_|ntn_|eyJ)[A-Za-z0-9_.+/=-]*)$",
            r#"://[^\s:@/?#"'`<>\\]*:([^\s/?#"'`<>\\]+)$"#,
            &named,
        ])
    });
    TAILS
        .iter()
        .filter_map(|tail| tail.captures(text)?.get(1))
        .find(|found| !is_only_markers(found.as_str()))
        .map(|found| found.range())
}

/// The values that were seen, to be known later with no name.
#[derive(Default, Clone)]
pub(super) struct Values {
    /// By their first bytes, their sizes, longest first.
    heads: HashMap<[u8; LENGTH], Vec<usize>>,
    all: HashSet<String>,
}
/// A file can have any number of values: from here on no new one is kept.
const VALUES_LIMIT: usize = 100_000;

impl Values {
    pub(super) fn add(&mut self, value: &str) {
        // `**value**` is known with no marks too, as it would be if it had none.
        if let Some(bare) = bare_of(value) {
            self.keep(bare);
        }
        self.keep(value);
    }

    fn keep(&mut self, value: &str) {
        if self.all.len() >= VALUES_LIMIT || self.all.contains(value) || !is_distinctive(value) {
            return;
        }
        let Some(head) = value.as_bytes().first_chunk::<LENGTH>() else {
            return;
        };
        let sizes = self.heads.entry(*head).or_default();
        if let Err(at) = sizes.binary_search_by(|size| value.len().cmp(size)) {
            sizes.insert(at, value.len());
        }
        self.all.insert(value.to_owned());
    }

    pub(super) fn find_in(&self, text: &str) -> Vec<Range<usize>> {
        let bytes = text.as_bytes();
        let mut out = Vec::new();
        if self.all.is_empty() {
            return out;
        }
        let word = |at: Option<usize>| {
            at.and_then(|at| bytes.get(at))
                .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
        };
        let mut at = 0;
        while let Some(head) = bytes
            .get(at..)
            .and_then(|rest| rest.first_chunk::<LENGTH>())
        {
            let size = self.heads.get(head).and_then(|sizes| {
                sizes.iter().copied().find(|size| {
                    text.get(at..at + size)
                        .is_some_and(|part| self.all.contains(part))
                        && (*size >= GLUED_LENGTH
                            || !(word(at.checked_sub(1)) || word(Some(at + size))))
                })
            });
            if let Some(size) = size {
                out.push(at..at + size);
                at += size;
            } else {
                at += 1;
            }
        }
        out
    }
}
