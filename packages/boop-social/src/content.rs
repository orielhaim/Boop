use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::LazyLock;

use linkify::{LinkFinder, LinkKind};
use nostr::nips::nip30::Nip30Tag;
use nostr::prelude::{Event, FromBech32, Kind, Nip19};
use pulldown_cmark::{CodeBlockKind, Event as Markdown, Options, Parser, Tag};
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::media::safe_public_url;

const REDACTED: &str = "[redacted Nostr secret]";
const MAX_CONTENT_NODES: usize = 512;
static SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:nostr:)?(?:nsec|ncryptsec)1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{20,}")
        .expect("secret identifier pattern")
});
static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:nostr:)?(?:npub|nprofile|note|nevent|naddr)1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+|[#＃﹟]|:[a-z0-9_-]+:",
    )
    .expect("inline content pattern")
});
static HASHTAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\A[\p{L}\p{M}\p{N}_]+\z").expect("hashtag pattern"));
static LINKS: LazyLock<LinkFinder> = LazyLock::new(|| {
    let mut finder = LinkFinder::new();
    finder.kinds(&[LinkKind::Url]);
    finder.url_must_have_scheme(true);
    finder
});

#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ContentFormat {
    PlainText,
    Markdown,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ContentMark {
    Paragraph,
    Heading { level: u8 },
    Quote,
    CodeBlock { language: Option<String> },
    List { start: Option<u64> },
    ListItem,
    Emphasis,
    Strong,
    Strikethrough,
    Link { url: String },
    Image { url: String },
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Enum, serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ContentNode {
    Text {
        text: String,
    },
    Code {
        text: String,
    },
    Link {
        url: String,
        label: String,
    },
    Mention {
        public_key: String,
        relay_hints: Vec<String>,
    },
    Event {
        id: String,
        author: Option<String>,
        relay_hints: Vec<String>,
    },
    Address {
        author: String,
        #[serde(rename = "address_kind")]
        kind: u16,
        identifier: String,
        relay_hints: Vec<String>,
    },
    Hashtag {
        name: String,
    },
    Emoji {
        shortcode: String,
        image_url: String,
    },
    Start {
        mark: ContentMark,
    },
    End,
    SoftBreak,
    HardBreak,
    Rule,
}

#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record, serde::Serialize)]
pub struct ContentDocument {
    pub format: ContentFormat,
    pub original: String,
    pub nodes: Vec<ContentNode>,
}

pub(crate) fn sanitize_text(text: &str) -> Cow<'_, str> {
    let text = SECRET.replace_all(text, REDACTED);
    if !text.contains('%') {
        return text;
    }
    let mut ranges = LINKS
        .links(&text)
        .filter(|link| contains_secret_identifier(link.as_str()));
    if let Some(first) = ranges.next() {
        let mut redacted = String::new();
        let mut end = 0;
        for link in std::iter::once(first).chain(ranges) {
            redacted.push_str(&text[end..link.start()]);
            redacted.push_str(REDACTED);
            end = link.end();
        }
        redacted.push_str(&text[end..]);
        redact_encoded(Cow::Owned(redacted))
    } else {
        drop(ranges);
        redact_encoded(text)
    }
}

fn redact_encoded(text: Cow<'_, str>) -> Cow<'_, str> {
    if !contains_secret_identifier(&text) {
        return text;
    }
    // Match on a decoded ASCII projection and translate byte offsets back to the original text.
    let mut decoded = String::with_capacity(text.len());
    let mut offsets = Vec::with_capacity(text.len() + 1);
    let mut offset = 0;
    while offset < text.len() {
        offsets.push(offset);
        let byte = text.as_bytes()[offset];
        let escape = (byte == b'%')
            .then(|| text.get(offset + 1..offset + 3))
            .flatten()
            .filter(|hex| hex.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        offset += if escape.is_some() { 3 } else { 1 };
        let value = escape.unwrap_or(byte);
        decoded.push(if value.is_ascii() {
            char::from(value)
        } else {
            ' '
        });
    }
    offsets.push(offset);
    let mut redacted = String::new();
    let mut end = 0;
    for found in SECRET.find_iter(&decoded) {
        redacted.push_str(&text[end..offsets[found.start()]]);
        redacted.push_str(REDACTED);
        end = offsets[found.end()];
    }
    redacted.push_str(&text[end..]);
    Cow::Owned(redacted)
}

pub(crate) const HASHTAG_MARKERS: [char; 3] = ['#', '＃', '﹟'];

pub(crate) fn normalize_hashtag(text: &str) -> Option<String> {
    let name = text.strip_prefix(HASHTAG_MARKERS).unwrap_or(text);
    if name.chars().take(129).count() > 128 || contains_secret_identifier(text) {
        return None;
    }
    let folded = unicode_fold(name);
    (folded.len() <= 128 && HASHTAG.is_match(&folded) && !contains_secret_identifier(&folded))
        .then_some(folded)
}

pub(crate) fn unicode_fold(text: &str) -> String {
    use caseless::Caseless;
    text.nfkc().default_case_fold().nfc().collect()
}

fn tokens(text: &str) -> impl Iterator<Item = std::ops::Range<usize>> + '_ {
    let mut cursor = 0;
    std::iter::from_fn(move || {
        let token = TOKEN.find_at(text, cursor)?;
        cursor = token.end();
        if token.as_str().starts_with(HASHTAG_MARKERS) {
            let tail = &text[cursor..];
            for (offset, ch) in tail.char_indices() {
                let end = offset + ch.len_utf8();
                let raw = &tail[offset..end];
                let admitted = if ch.is_ascii() {
                    ch.is_ascii_alphanumeric() || ch == '_'
                } else {
                    HASHTAG.is_match(raw) || HASHTAG.is_match(&unicode_fold(raw))
                };
                if !admitted {
                    break;
                }
                cursor += ch.len_utf8();
            }
        }
        Some(token.start()..cursor)
    })
}

fn hashtag_at(text: &str, token: &std::ops::Range<usize>) -> Option<String> {
    (text[token.clone()].starts_with(HASHTAG_MARKERS)
        && !text[..token.start].ends_with(char::is_alphanumeric))
    .then(|| normalize_hashtag(&text[token.clone()]))
    .flatten()
}

pub(crate) fn hashtags_in_text(text: &str) -> Vec<String> {
    tokens(text)
        .filter_map(|token| hashtag_at(text, &token))
        .collect()
}

pub(crate) fn contains_secret_identifier(text: &str) -> bool {
    SECRET.is_match(text)
        || (text.contains('%')
            && SECRET.is_match(&percent_encoding::percent_decode_str(text).decode_utf8_lossy()))
}

pub(crate) fn reference(text: &str) -> Option<Nip19> {
    if text.len() > 2_048 {
        return None;
    }
    let text = text
        .get(..6)
        .filter(|prefix| prefix.eq_ignore_ascii_case("nostr:"))
        .map_or(text, |_| &text[6..]);
    let entity = Nip19::from_bech32(text).ok()?;
    match &entity {
        Nip19::Pubkey(key) => {
            key.xonly().ok()?;
        }
        Nip19::Profile(profile) => {
            profile.public_key.xonly().ok()?;
        }
        Nip19::Coordinate(value) => {
            value.coordinate.public_key.xonly().ok()?;
            if !value.coordinate.kind.is_addressable()
                || contains_secret_identifier(&value.coordinate.identifier)
            {
                return None;
            }
        }
        Nip19::EventId(_) | Nip19::Event(_) => {}
        _ => return None,
    }
    Some(entity)
}

pub(crate) fn content_link_ranges(text: &str) -> impl Iterator<Item = (&str, usize)> {
    LINKS.links(text).map(|link| (link.as_str(), link.end()))
}

fn reference_boundary(text: &str, token: &std::ops::Range<usize>) -> bool {
    !text[..token.start]
        .chars()
        .next_back()
        .is_some_and(char::is_alphanumeric)
        && !text[token.end..]
            .chars()
            .next()
            .is_some_and(char::is_alphanumeric)
}

pub(crate) fn inline_references(text: &str) -> impl Iterator<Item = Nip19> {
    LINKS
        .spans(text)
        .filter(|span| span.kind().is_none())
        .flat_map(|span| {
            let text = span.as_str();
            tokens(text)
                .filter(move |token| reference_boundary(text, token))
                .filter_map(|token| reference(&text[token]))
        })
}

fn link_url(text: &str) -> Option<String> {
    if text.len() > 2048 || text.contains(REDACTED) || contains_secret_identifier(text) {
        return None;
    }
    let url = url::Url::parse(text).ok()?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let mut checked = url.clone();
    checked.set_fragment(None);
    checked.set_scheme("https").ok()?;
    safe_public_url(checked.as_str())?;
    Some(url.to_string())
}

fn entity(text: &str) -> Option<ContentNode> {
    use ContentNode::*;
    let relay_hints = |relays: Vec<nostr::prelude::RelayUrl>| {
        relays
            .into_iter()
            .take(4)
            .map(|url| url.to_string())
            .filter(|url| !contains_secret_identifier(url))
            .filter_map(|url| crate::relay::canonical_url(&url, false).ok())
            .collect()
    };
    Some(match reference(text)? {
        Nip19::Pubkey(key) => Mention {
            public_key: key.to_hex(),
            relay_hints: Vec::new(),
        },
        Nip19::Profile(profile) => Mention {
            public_key: profile.public_key.to_hex(),
            relay_hints: relay_hints(profile.relays),
        },
        Nip19::EventId(id) => Event {
            id: id.to_hex(),
            author: None,
            relay_hints: Vec::new(),
        },
        Nip19::Event(event) => Event {
            id: event.event_id.to_hex(),
            author: event
                .author
                .filter(|key| key.xonly().is_ok())
                .map(|key| key.to_hex()),
            relay_hints: relay_hints(event.relays),
        },
        Nip19::Coordinate(value) => {
            let coord = value.coordinate;
            Address {
                author: coord.public_key.to_hex(),
                kind: coord.kind.as_u16(),
                identifier: coord.identifier,
                relay_hints: relay_hints(value.relays),
            }
        }
        _ => return None,
    })
}

fn push_text(nodes: &mut Vec<ContentNode>, text: &str) {
    if text.is_empty() {
        return;
    }
    if let Some(ContentNode::Text { text: tail }) = nodes.last_mut() {
        tail.push_str(text);
    } else {
        nodes.push(ContentNode::Text {
            text: text.to_owned(),
        });
    }
}

fn entities(text: &str, emoji: &HashMap<String, String>, nodes: &mut Vec<ContentNode>) {
    let mut end = 0;
    for token in tokens(text) {
        let token_text = &text[token.clone()];
        let node = if token_text.starts_with(HASHTAG_MARKERS) {
            hashtag_at(text, &token).map(|name| ContentNode::Hashtag { name })
        } else if let Some(shortcode) = token_text
            .strip_prefix(':')
            .and_then(|s| s.strip_suffix(':'))
        {
            emoji.get(shortcode).map(|url| ContentNode::Emoji {
                shortcode: shortcode.to_owned(),
                image_url: url.clone(),
            })
        } else {
            if !reference_boundary(text, &token) {
                continue;
            }
            entity(token_text)
        };
        if let Some(node) = node {
            push_text(nodes, &text[end..token.start]);
            nodes.push(node);
            end = token.end;
        }
        if nodes.len() > MAX_CONTENT_NODES {
            return;
        }
    }
    push_text(nodes, &text[end..]);
}

fn inline(text: &str, emoji: &HashMap<String, String>, nodes: &mut Vec<ContentNode>) {
    for span in LINKS.spans(text) {
        if span.kind().is_none() {
            entities(span.as_str(), emoji, nodes);
        } else if let Some(url) = link_url(span.as_str()) {
            nodes.push(ContentNode::Link {
                url,
                label: span.as_str().to_owned(),
            });
        } else {
            push_text(nodes, span.as_str());
        }
        if nodes.len() > MAX_CONTENT_NODES {
            return;
        }
    }
}

fn mark(tag: Tag<'_>) -> Option<ContentMark> {
    use ContentMark::*;
    Some(match tag {
        Tag::Paragraph => Paragraph,
        Tag::Heading { level, .. } => Heading { level: level as u8 },
        Tag::BlockQuote(_) => Quote,
        Tag::CodeBlock(kind) => CodeBlock {
            language: match kind {
                CodeBlockKind::Indented => None,
                CodeBlockKind::Fenced(value) => value
                    .split_whitespace()
                    .next()
                    .filter(|word| {
                        word.len() <= 64
                            && word
                                .bytes()
                                .all(|byte| byte.is_ascii_alphanumeric() || b"+_-".contains(&byte))
                    })
                    .map(str::to_owned),
            },
        },
        Tag::List(start) => List { start },
        Tag::Item => ListItem,
        Tag::Emphasis => Emphasis,
        Tag::Strong => Strong,
        Tag::Strikethrough => Strikethrough,
        Tag::Link { dest_url, .. } => Link {
            url: link_url(&dest_url)?,
        },
        Tag::Image { dest_url, .. } => Image {
            url: safe_public_url(&dest_url)?.to_string(),
        },
        _ => return None,
    })
}

fn markdown(text: &str, emoji: &HashMap<String, String>, nodes: &mut Vec<ContentNode>) {
    let mut stack = Vec::new();
    let mut literal = 0_u32;
    for event in Parser::new_ext(text, Options::ENABLE_STRIKETHROUGH) {
        match event {
            Markdown::Start(tag) => {
                let raw = matches!(
                    tag,
                    Tag::CodeBlock(_) | Tag::Link { .. } | Tag::Image { .. } | Tag::HtmlBlock
                );
                literal += u32::from(raw);
                let mark = mark(tag);
                stack.push((raw, mark.is_some()));
                if let Some(mark) = mark {
                    nodes.push(ContentNode::Start { mark });
                }
            }
            Markdown::End(_) => {
                if let Some((raw, rendered)) = stack.pop() {
                    literal -= u32::from(raw);
                    if rendered {
                        nodes.push(ContentNode::End);
                    }
                }
            }
            Markdown::Text(text) if literal == 0 => inline(&sanitize_text(&text), emoji, nodes),
            Markdown::Text(text) | Markdown::Html(text) | Markdown::InlineHtml(text) => {
                push_text(nodes, &sanitize_text(&text));
            }
            Markdown::Code(text) => nodes.push(ContentNode::Code {
                text: sanitize_text(&text).into_owned(),
            }),
            Markdown::SoftBreak => nodes.push(ContentNode::SoftBreak),
            Markdown::HardBreak => nodes.push(ContentNode::HardBreak),
            Markdown::Rule => nodes.push(ContentNode::Rule),
            _ => {}
        }
        if nodes.len() > MAX_CONTENT_NODES {
            return;
        }
    }
}

pub(crate) fn document(event: &Event) -> ContentDocument {
    let original = sanitize_text(&event.content).into_owned();
    let mut emoji = HashMap::new();
    for tag in event.tags.iter() {
        let Ok(Nip30Tag::Emoji {
            shortcode,
            image_url,
            ..
        }) = Nip30Tag::try_from(tag)
        else {
            continue;
        };
        if let Some(url) = safe_public_url(image_url.as_str()).filter(|_| shortcode.len() <= 64) {
            emoji.entry(shortcode).or_insert_with(|| url.to_string());
        }
    }
    let mut nodes = Vec::new();
    let mut format = ContentFormat::PlainText;
    if event.kind == Kind::LongFormTextNote {
        format = ContentFormat::Markdown;
        markdown(&original, &emoji, &mut nodes);
    } else {
        inline(&original, &emoji, &mut nodes);
    }
    if nodes.len() > MAX_CONTENT_NODES {
        format = ContentFormat::PlainText;
        nodes = vec![ContentNode::Text {
            text: original.clone(),
        }];
    }
    ContentDocument {
        format,
        original,
        nodes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nostr::prelude::{EventBuilder, FinalizeEvent, Keys, Tag, ToBech32};

    #[test]
    fn hashtag_normalization_uses_nfkc_full_casefold_and_one_prefix() {
        assert_eq!(normalize_hashtag("#Straße"), Some("strasse".to_owned()));
        assert_eq!(
            normalize_hashtag("ＳＴＲＡＳＳＥ"),
            Some("strasse".to_owned())
        );
        assert_eq!(normalize_hashtag("#עברית_2"), Some("עברית_2".to_owned()));
        assert_eq!(normalize_hashtag("##topic"), None);
        assert_eq!(normalize_hashtag("topic name"), None);
        let name = "a".repeat(128);
        for marker in HASHTAG_MARKERS {
            assert_eq!(
                normalize_hashtag(&format!("{marker}{name}")),
                Some(name.clone())
            );
        }
        assert_eq!(
            normalize_hashtag(&format!("＃{}", "ａ".repeat(128))),
            Some(name.clone())
        );
        assert_eq!(normalize_hashtag(&format!("#{name}a")), None);
        assert_eq!(normalize_hashtag(&format!("#İ{}", &name[..126])), None);
    }

    #[test]
    fn document_recognizes_each_hashtag_marker_at_word_boundaries() {
        let event = EventBuilder::new(
            Kind::TextNote,
            "#One ＃Two ﹟Three ＃a＿b #caⓣs #tag🙂 x#no x＃no x﹟no",
        )
        .finalize(&Keys::generate())
        .unwrap();
        let names: Vec<_> = document(&event)
            .nodes
            .into_iter()
            .filter_map(|node| match node {
                ContentNode::Hashtag { name } => Some(name),
                _ => None,
            })
            .collect();
        assert_eq!(names, ["one", "two", "three", "a_b", "cats", "tag"]);
        assert_eq!(hashtags_in_text(&event.content), names);
    }

    #[test]
    fn compatibility_width_hashtags_cannot_expose_an_encoded_secret() {
        let keys = Keys::generate();
        let secret = keys.secret_key().to_bech32().unwrap();
        let wide: String = secret
            .chars()
            .map(|ch| char::from_u32(ch as u32 + 0xfee0).unwrap())
            .collect();
        let text = format!("＃{wide}");
        let event = EventBuilder::new(Kind::TextNote, &text)
            .finalize(&keys)
            .unwrap();

        assert!(normalize_hashtag(&text).is_none());
        assert!(hashtags_in_text(&text).is_empty());
        assert!(
            !document(&event)
                .nodes
                .iter()
                .any(|node| matches!(node, ContentNode::Hashtag { .. }))
        );
    }

    #[test]
    fn text_note_preserves_plain_content_and_only_exposes_public_identifiers() {
        let keys = Keys::generate();
        let public = keys.public_key().to_bech32().unwrap();
        let secret = keys.secret_key().to_bech32().unwrap();
        let secret_url = format!("https://example.com/nsec%31{}", &secret[5..]);
        let encoded = format!("nostr%3Ansec%31{}", &secret[5..]);
        let input = format!(
            "**plain** nostr:{public} #עברית :hello: https://example.com/path, nostr:{secret} {secret_url} עברית({encoded})."
        );
        let event = EventBuilder::new(Kind::TextNote, &input)
            .tag(Tag::parse(["emoji", "hello", "https://example.com/hello.png"]).unwrap())
            .finalize(&keys)
            .unwrap();
        let doc = document(&event);
        assert_eq!(doc.format, ContentFormat::PlainText);
        assert_eq!(
            doc.original,
            input
                .replace(&format!("nostr:{secret}"), REDACTED)
                .replace(&secret_url, REDACTED)
                .replace(&encoded, REDACTED)
        );
        assert!(doc.nodes.iter().any(
            |node| matches!(node, ContentNode::Text { text } if text.starts_with("**plain**"))
        ));
        assert!(doc.nodes.contains(&ContentNode::Mention {
            public_key: keys.public_key().to_hex(),
            relay_hints: Vec::new(),
        }));
        assert!(doc.nodes.contains(&ContentNode::Hashtag {
            name: "עברית".to_owned()
        }));
        assert!(doc.nodes.contains(&ContentNode::Emoji {
            shortcode: "hello".to_owned(),
            image_url: "https://example.com/hello.png".to_owned(),
        }));
        assert_eq!(
            doc.nodes
                .iter()
                .filter(|node| matches!(node, ContentNode::Link { .. }))
                .count(),
            1
        );
        assert!(reference(&secret).is_none());
    }

    #[test]
    fn article_does_not_make_html_or_dangerous_links_executable() {
        let event = EventBuilder::new(
            Kind::LongFormTextNote,
            "# Intro\n\n**Two** [external](https://example.com/) [danger](javascript:alert%281%29) <img src=a>\n\n`#code`",
        )
        .finalize(&Keys::generate()).unwrap();
        let doc = document(&event);
        assert_eq!(doc.format, ContentFormat::Markdown);
        assert!(doc.nodes.contains(&ContentNode::Start {
            mark: ContentMark::Heading { level: 1 }
        }));
        assert!(doc.nodes.contains(&ContentNode::Start {
            mark: ContentMark::Strong
        }));
        assert!(doc.nodes.contains(&ContentNode::Start {
            mark: ContentMark::Link {
                url: "https://example.com/".to_owned()
            }
        }));
        let destinations: Vec<_> = doc
            .nodes
            .iter()
            .filter_map(|node| match node {
                ContentNode::Start {
                    mark: ContentMark::Link { url } | ContentMark::Image { url },
                } => Some(url.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(destinations, ["https://example.com/"]);
        assert!(doc.nodes.iter().any(
            |node| matches!(node, ContentNode::Text { text } if text.contains("<img src=a>"))
        ));
        assert!(doc.nodes.contains(&ContentNode::Code {
            text: "#code".to_owned()
        }));
        assert_eq!(doc.original, event.content);
    }
}
