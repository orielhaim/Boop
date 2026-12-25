//! Offline assessments. Only bounded structured reports cross the JNI boundary.
mod files;
mod links;

use jni::{
    objects::{JClass, JString},
    sys::{jclass, jint, jstring},
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "lowercase")]
enum Level {
    #[default]
    Low,
    Unknown,
    Caution,
    High,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Assessment {
    level: Level,
    reasons: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    detected_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    host: Option<String>,
}

impl Assessment {
    fn flag(&mut self, level: Level, reason: &'static str) {
        self.level = self.level.max(level);
        if !self.reasons.contains(&reason) {
            self.reasons.push(reason);
        }
    }
}

// IDNA already supplies the same ICU data. Default_Ignorable_Code_Point
// includes Bidi_Control, variation selectors, zero-width characters and tags.
// Permit ordinary emoji presentation and joining only in pictographic context.
fn invisible_risk(text: &str) -> Option<Level> {
    use icu_properties::{
        CodePointSetData,
        props::{BidiControl, DefaultIgnorableCodePoint, EmojiModifier, ExtendedPictographic},
    };

    if text.is_ascii() {
        return text
            .bytes()
            .any(|byte| byte.is_ascii_control())
            .then_some(Level::High);
    }
    let mut risk = None;
    let bidi = CodePointSetData::new::<BidiControl>();
    let invisible = CodePointSetData::new::<DefaultIgnorableCodePoint>();
    let picture = CodePointSetData::new::<ExtendedPictographic>();
    let modifier = CodePointSetData::new::<EmojiModifier>();
    let mut chars = text.chars().peekable();
    let mut after_picture = false;
    let mut presentation = false;
    while let Some(ch) = chars.next() {
        if ch.is_control() || bidi.contains(ch) || matches!(ch, '\u{2028}' | '\u{2029}') {
            return Some(Level::High);
        }
        if invisible.contains(ch) {
            match ch {
                '\u{fe0e}' | '\u{fe0f}' if after_picture && !presentation => {
                    presentation = true;
                    continue;
                }
                '\u{200d}'
                    if after_picture && chars.peek().is_some_and(|c| picture.contains(*c)) => {}
                _ => risk = Some(Level::Caution),
            }
        }
        after_picture = picture.contains(ch) || (after_picture && modifier.contains(ch));
        presentation = false;
    }
    risk
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Mode {
    HighConfidence,
    MediumConfidence,
    BestGuess,
}

impl From<Mode> for magika::PredictionMode {
    fn from(value: Mode) -> Self {
        match value {
            Mode::HighConfidence => Self::HighConfidence,
            Mode::MediumConfidence => Self::MediumConfidence,
            Mode::BestGuess => Self::BestGuess,
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Link {
        url: String,
        label: Option<String>,
    },
    File {
        name: String,
        #[serde(rename = "type")]
        mime: String,
        path: Option<String>,
        mode: Mode,
    },
    Shutdown,
}

fn execute(request: &str) -> Option<String> {
    if request.len() > 64 * 1024 {
        return None;
    }
    let result = match serde_json::from_str::<Request>(request).ok()? {
        Request::Link { url, label } => links::assess(&url, label.as_deref()),
        Request::File {
            name,
            mime,
            path,
            mode,
        } => {
            if name.len() > 4096
                || mime.len() > 1024
                || path.as_ref().is_some_and(|p| p.len() > 4096)
            {
                return None;
            }
            files::assess(&name, &mime, path.as_deref(), mode.into())
        }
        Request::Shutdown => {
            files::shutdown();
            return Some(r#"{"kind":"stopped"}"#.into());
        }
    };
    serde_json::to_string(&result).ok()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_boop_plugins_GuardianAngelNative_version(
    _env: jni::EnvUnowned<'_>,
    _class: jclass,
) -> jint {
    1
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_app_boop_plugins_GuardianAngelNative_execute<'caller>(
    mut unowned_env: jni::EnvUnowned<'caller>,
    _class: JClass<'caller>,
    _scope: JString<'caller>,
    request: JString<'caller>,
) -> jstring {
    unowned_env
        .with_env(|env| -> jni::errors::Result<jstring> {
            let request = request.try_to_string(env)?;
            let result = execute(&request);
            Ok(env
                .new_string(result.as_deref().unwrap_or("{}"))?
                .into_raw())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>()
}

#[cfg(test)]
mod tests {
    use super::*;
    use icu_properties::{CodePointSetData, props::BidiControl};
    use proptest::prelude::*;

    #[test]
    fn covers_every_bidi_control_and_preserves_ordinary_multilingual_text() {
        for value in CodePointSetData::new::<BidiControl>()
            .iter_ranges()
            .flatten()
        {
            let ch = char::from_u32(value).unwrap();
            let name = format!("photo{ch}.png");
            assert_eq!(invisible_risk(&name), Some(Level::High));
            let address = format!("https://example.org/{name}");
            for url in [
                address.clone(),
                url::Url::parse(&address).unwrap().to_string(),
            ] {
                assert!(links::assess(&url, None).reasons.contains(&"linkInvisible"));
            }
            let result = files::assess(
                &name,
                "image/png",
                None,
                magika::PredictionMode::HighConfidence,
            );
            assert!(result.reasons.contains(&"fileInvisible"));
        }
        for ch in [
            '\u{180b}',
            '\u{200b}',
            '\u{200d}',
            '\u{fe0f}',
            '\u{e0100}',
            '\u{e017f}',
            '\u{e0073}',
        ] {
            assert_eq!(invisible_risk(&format!("p{ch}df")), Some(Level::Caution));
        }
        for name in ["קובץ 2026.jpg", "שלום ❤️", "👩🏽‍💻.png", "家族 👨‍👩‍👧‍👦", "كتاب.pdf"]
        {
            assert_eq!(invisible_risk(name), None, "{name:?}");
        }
    }

    proptest! {
        #[test]
        fn arbitrary_labels_and_destinations_cannot_escape_the_report(
            destination in ".{0,256}", label in ".{0,128}"
        ) {
            let url = format!("https://{destination}.example.org/?q=private-query-token");
            let report = links::assess(&url, Some(&format!("private-label-token{label}")));
            let json = serde_json::to_string(&report).unwrap();
            prop_assert!(!json.contains("private-query-token") && !json.contains("private-label-token"));
            prop_assert!(json.len() <= 2048);
            prop_assert_eq!(report.level == Level::Low, report.reasons.is_empty());
            if let Some(host) = report.host {
                prop_assert!(host.len() <= 253 && host.is_ascii());
                prop_assert!(!host.contains(['/', '?', '#', '@']));
            }
        }

        #[test]
        fn metadata_alone_never_authorizes_a_preview(
            name in ".{0,128}", mime in ".{0,64}", mode in 0usize..3
        ) {
            let mode = [magika::PredictionMode::HighConfidence, magika::PredictionMode::MediumConfidence,
                magika::PredictionMode::BestGuess][mode];
            let report = files::assess(&name, &mime, None, mode);
            prop_assert_ne!(report.level, Level::Low);
            prop_assert!(report.detected_type.is_none());
            prop_assert!(report.reasons.contains(&"fileUnverified"));
        }

        #[test]
        fn executable_suffixes_survive_untrusted_prefixes(
            stem in ".{0,128}", ext in prop::sample::select(vec!["exe","ApK","PY","js","ＥＸＥ","dll","SH"])
        ) {
            let name = format!("{stem}.pdf.{ext}");
            let report = files::assess(&name, "", None, magika::PredictionMode::HighConfidence);
            prop_assert_eq!(report.level, Level::High);
            prop_assert!(report.reasons.contains(&"fileDoubleExtension"));
        }
    }

    #[test]
    fn refuses_unrecognized_commands_and_never_echoes_paths_or_queries() {
        assert!(execute(r#"{"kind":"invalid"}"#).is_none());
        assert!(execute(r#"{"kind":"link","url":"","name":"value"}"#).is_none());
        assert!(execute(r#"{"kind":"file","name":"a","type":"b","mode":"invalid"}"#).is_none());
        assert!(execute(&"a".repeat(65_537)).is_none());
        let report = execute(r#"{"kind":"link","url":"https://example.net/?id=private"}"#).unwrap();
        assert!(!report.contains("private"));
        assert!(report.contains("example.net"));
        for mode in ["high-confidence", "medium-confidence", "best-guess"] {
            let request = serde_json::json!({"kind":"file","name":"private.png","type":"image/png","mode":mode});
            let result = execute(&request.to_string()).unwrap();
            assert!(!result.contains("private"));
            assert!(!result.contains(r#""level":"low""#));
        }
    }
}
