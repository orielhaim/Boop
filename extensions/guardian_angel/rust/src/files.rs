use crate::{Assessment, Level, invisible_risk};
use magika::{
    Backend, FeaturesOr, Input, Options, OverwriteReason, PredictionMode, Runtime, Session,
    TypeInfo,
};
use std::{
    fs::File,
    io::{Read, Seek},
    path::Path,
    sync::Mutex,
};
use unicode_normalization::UnicodeNormalization;

static SESSION: Mutex<Option<Session>> = Mutex::new(None);

pub(crate) fn shutdown() {
    if let Ok(mut session) = SESSION.lock() {
        *session = None;
    }
}

pub(crate) fn assess(
    name: &str,
    mime: &str,
    path: Option<&str>,
    mode: PredictionMode,
) -> Assessment {
    let mut report = Assessment::default();
    let declared = normalized_mime(mime);
    let normalized: String = name.nfkc().collect();
    let extension = assess_name(&mut report, &normalized, name);
    classify(&mut report, "", &declared);
    let Some(path) = path else {
        report.flag(Level::Unknown, "fileUnverified");
        return report;
    };
    let Some(mut file) = open_regular_file(Path::new(path)) else {
        report.flag(Level::Unknown, "fileUnavailable");
        return report;
    };

    // Short scripts can be classified as generic text below the model's
    // minimum input length. Check the interpreter marker independently.
    let mut header = [0u8; 5];
    if file.read(&mut header).is_err() || file.rewind().is_err() {
        report.flag(Level::Unknown, "fileUnavailable");
        return report;
    }
    if header.starts_with(b"#!") || header == *b"\xef\xbb\xbf#!" {
        report.flag(Level::High, "fileScript");
    }

    let Some(result) = identify(file, mode) else {
        report.flag(Level::Unknown, "fileUnavailable");
        return report;
    };
    let info = result.info();
    if matches!(info.group, "unknown" | "undefined") || info.label == "empty" {
        report.flag(Level::Unknown, "fileUnidentified");
    } else {
        if matches!(result.debug_info(), Some(magika::DebugInfo::Heuristic)) {
            // A short UTF-8 prefix is insufficient evidence of a text format.
            report.flag(Level::Unknown, "fileLowConfidence");
        }
        report.detected_type = Some(
            if generic_mime(info.mime_type) {
                info.label
            } else {
                info.mime_type
            }
            .to_owned(),
        );
        let detected = normalized_mime(info.mime_type);
        if !generic_mime(&declared) && !mime_aliases(&declared, &detected) {
            report.flag(Level::Caution, "fileMimeMismatch");
        }
        if let Some(ext) = extension
            && !extension_matches(&ext, info)
        {
            report.flag(Level::Caution, "fileExtensionMismatch");
        }
    }

    // Lower prediction modes may suggest a type, never silently authorize a
    // decoder for a guess that would have failed the high-confidence test.
    if let Some(model) = result.debug_info().and_then(|debug| debug.model()) {
        let index = model.best_guess();
        if !PredictionMode::HighConfidence.is_confident(model.output[index], index)
            || matches!(
                model.overwrite_reason,
                Some(
                    OverwriteReason::LowConfidence
                        | OverwriteReason::ResolversVeto
                        | OverwriteReason::RulesVeto
                )
            )
        {
            report.flag(Level::Unknown, "fileLowConfidence");
        }
    }
    if result.content_types.len() > 1 {
        report.flag(Level::Caution, "fileAmbiguous");
    }
    // A secondary resolver result may be the executable part of a container.
    for kind in result.content_types() {
        let actual = kind.info();
        if actual.group == "executable" {
            report.flag(Level::High, "fileExecutable");
        }
        classify(&mut report, actual.label, actual.mime_type);
    }
    report
}

fn identify(file: File, mode: PredictionMode) -> Option<magika::RegularFileType> {
    let mut options = Options::default();
    options.prediction_mode = mode;
    options.follow_symlink = false;
    options.use_resolvers = true;
    options.debug_mode = true;
    // File-backed inputs read windows and resolver-specific ranges. Supplying
    // no path prevents the original filename from biasing identification.
    let input = Input::from_file(file).ok()?;
    let features = match FeaturesOr::extract_content(input, &options).ok()? {
        FeaturesOr::Ruled(result) => return Some(result),
        FeaturesOr::Features(features) => features,
    };
    let mut cached = SESSION.lock().ok()?;
    if cached.is_none() {
        let runtime = Runtime::builder()
            .with_backend(Backend::Cpu)
            .with_options(options)
            .build()
            .ok()?;
        *cached = Some(runtime.session().ok()?);
    }
    let session = cached.as_mut()?;
    session.options_mut().prediction_mode = mode;
    session.identify_features(&features).ok()
}

fn open_regular_file(path: &Path) -> Option<File> {
    if !std::fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    #[cfg(unix)]
    let file = {
        use rustix::fs::{Mode, OFlags, open};
        // A final component swapped after the metadata check must neither
        // follow a link nor block the assessment worker on a pipe.
        let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
        File::from(open(path, flags, Mode::empty()).ok()?)
    };
    #[cfg(not(unix))]
    let file = {
        let mut options = File::options();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
        }
        options.open(path).ok()?
    };
    file.metadata().ok()?.is_file().then_some(file)
}

fn extension_risk(ext: &str) -> Option<&'static str> {
    match ext {
        "apk" | "apks" | "xapk" | "app" | "appx" | "com" | "cpl" | "dll" | "dmg" | "dylib"
        | "elf" | "exe" | "hta" | "ipa" | "jar" | "lnk" | "msi" | "msix" | "msp" | "pif"
        | "reg" | "scf" | "scr" | "so" | "url" | "wasm" | "xll" => Some("fileDangerousExtension"),
        "bat" | "cmd" | "cjs" | "ps1" | "psm1" | "js" | "jse" | "mjs" | "py" | "pyw" | "sh"
        | "bash" | "zsh" | "ksh" | "vbs" | "vbe" | "php" | "rb" | "pl" | "wsf" | "wsh" | "vb"
        | "lua" | "ahk" | "command" | "desktop" => Some("fileScript"),
        "docm" | "xlsm" | "xlsb" | "pptm" | "htm" | "html" | "mht" | "mhtml" | "svg" | "xhtml"
        | "xsl" | "xslt" => Some("fileActiveContent"),
        _ => None,
    }
}

fn assess_name(report: &mut Assessment, normalized: &str, original: &str) -> Option<String> {
    let raw = normalized.rsplit(['/', '\\']).next().unwrap_or_default();
    let base = raw.trim().trim_end_matches(['.', ' ']);
    if let Some(level) = invisible_risk(original) {
        report.flag(level, "fileInvisible");
    }
    if base != normalized
        || base.is_empty()
        || base.chars().count() > 255
        || base.contains("   ")
        || base.contains(':')
        || original.contains(['\u{2024}', '\u{3002}', '\u{ff0e}', '\u{ff61}'])
        || normalized.rsplit_once('.').map(|p| p.1) != original.rsplit_once('.').map(|p| p.1)
    {
        report.flag(Level::Caution, "fileSuspiciousName");
    }
    let (stem, suffix) = base.rsplit_once('.')?;
    let ext = suffix.trim().to_ascii_lowercase();
    if suffix.trim() != suffix
        || !ext.is_ascii()
        || stem.is_empty()
        || stem.ends_with(char::is_whitespace)
    {
        report.flag(Level::Caution, "fileSuspiciousName");
    }
    let risk = extension_risk(&ext);
    if let Some(reason) = risk {
        report.flag(
            if reason == "fileActiveContent" {
                Level::Caution
            } else {
                Level::High
            },
            reason,
        );
    }
    if stem.split('.').skip(1).any(|part| {
        let inner = part.trim().to_ascii_lowercase();
        extension_risk(&inner).is_some()
            || (risk.is_some()
                && matches!(
                    inner.as_str(),
                    "pdf"
                        | "jpg"
                        | "jpeg"
                        | "gif"
                        | "png"
                        | "doc"
                        | "docx"
                        | "xls"
                        | "xlsx"
                        | "ppt"
                        | "pptx"
                        | "zip"
                        | "rar"
                        | "txt"
                        | "rtf"
                        | "csv"
                        | "mp3"
                        | "mp4"
                        | "wav"
                        | "webm"
                        | "mkv"
                        | "webp"
                        | "heic"
                ))
    }) {
        report.flag(Level::High, "fileDoubleExtension");
    }
    Some(ext)
}

fn classify(report: &mut Assessment, label: &str, mime: &str) {
    if matches!(
        label,
        "jar" | "msi" | "msix" | "lnk" | "crx" | "hta" | "deb" | "rpm" | "dmg" | "jnlp"
    ) || matches!(
        mime,
        "application/x-msdownload"
            | "application/vnd.android.package-archive"
            | "application/x-msi"
            | "application/x-executable"
            | "application/x-dosexec"
            | "application/java-archive"
            | "application/wasm"
    ) {
        report.flag(Level::High, "fileExecutable");
    }
    if matches!(
        label,
        "shell"
            | "javascript"
            | "typescript"
            | "python"
            | "powershell"
            | "batch"
            | "autohotkey"
            | "autoit"
            | "php"
            | "perl"
            | "ruby"
            | "lua"
            | "tcl"
            | "asp"
            | "vba"
            | "vbe"
            | "scriptwsf"
            | "coffeescript"
            | "awk"
    ) || matches!(
        mime,
        "text/javascript"
            | "application/javascript"
            | "text/ecmascript"
            | "application/ecmascript"
            | "text/x-javascript"
            | "application/x-javascript"
            | "application/x-sh"
            | "text/x-shellscript"
            | "text/x-python"
            | "text/x-msdos-batch"
            | "application/x-powershell"
    ) {
        report.flag(Level::High, "fileScript");
    }
    if matches!(
        mime,
        "text/html"
            | "application/xhtml+xml"
            | "image/svg+xml"
            | "application/postscript"
            | "application/hta"
    ) || mime.to_ascii_lowercase().contains("macroenabled")
        || matches!(label, "swf" | "mht" | "ipynb")
    {
        report.flag(Level::Caution, "fileActiveContent");
    }
}

fn normalized_mime(mime: &str) -> String {
    mime.split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

fn generic_mime(mime: &str) -> bool {
    matches!(
        mime,
        "" | "*/*" | "application/octet-stream" | "binary/octet-stream" | "application/binary"
    )
}

fn mime_aliases(declared: &str, detected: &str) -> bool {
    fn canonical(mime: &str) -> &str {
        match mime {
            "image/jpg" | "image/pjpeg" => "image/jpeg",
            "image/heif" => "image/heic",
            "audio/mp3" | "audio/x-mp3" => "audio/mpeg",
            "audio/x-wav" | "audio/wave" => "audio/wav",
            "audio/x-flac" => "audio/flac",
            "audio/x-m4a" => "audio/mp4",
            "video/matroska" | "application/x-matroska" => "video/x-matroska",
            "application/ogg" | "application/x-ogg" | "audio/opus" => "audio/ogg",
            "video/x-m4v" => "video/mp4",
            "application/x-zip-compressed" => "application/zip",
            _ => mime,
        }
    }
    canonical(declared) == canonical(detected)
        || (matches!(declared, "image/*" | "audio/*" | "video/*")
            && detected.starts_with(declared.trim_end_matches('*')))
        || matches!(
            (canonical(declared), detected),
            ("audio/mp4", "video/mp4") | ("audio/webm", "video/webm")
        )
}

fn extension_matches(ext: &str, info: &TypeInfo) -> bool {
    info.extensions
        .iter()
        .any(|known| ext.eq_ignore_ascii_case(known))
        || matches!(
            (info.label, ext),
            ("mp4", "m4a" | "m4v")
                | ("ogg", "opus" | "oga")
                | ("jpeg", "jpe" | "jfif")
                | ("mpegts", "m2ts")
                | ("mkv", "mka")
                | ("qt", "qt")
        )
        || (info.extensions.is_empty()
            && !matches!(
                ext,
                "jpg" | "jpeg" | "png" | "gif" | "webp" | "mp3" | "mp4" | "mkv" | "pdf" | "webm"
            ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        sync::atomic::{AtomicU64, Ordering},
    };

    static NEXT_FILE: AtomicU64 = AtomicU64::new(0);

    fn temp_file(extension: &str, bytes: &[u8]) -> String {
        let id = NEXT_FILE.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "guardian-angel-files-{}-{id}.{extension}",
            std::process::id()
        ));
        fs::write(&path, bytes).unwrap();
        path.to_string_lossy().into_owned()
    }

    fn reasons(report: &Assessment) -> &[&'static str] {
        &report.reasons
    }

    #[test]
    fn executable_and_script_detection_is_independent_of_the_filename() {
        let path = temp_file("bin", b"#!/bin/sh\necho hello\n");
        for name in ["document", "invoice.pdf", "sample.jpg"] {
            let result = assess(
                name,
                "image/jpeg",
                Some(&path),
                PredictionMode::HighConfidence,
            );
            assert_eq!(result.level, Level::High, "{result:?}");
            assert!(result.reasons.contains(&"fileScript"));
        }
        fs::remove_file(path).unwrap();
        let executable = std::env::current_exe().unwrap();
        let result = assess(
            "photo",
            "image/jpeg",
            executable.to_str(),
            PredictionMode::HighConfidence,
        );
        assert!(result.reasons.contains(&"fileExecutable"), "{result:?}");
        assert!(result.reasons.contains(&"fileMimeMismatch"), "{result:?}");
    }

    #[test]
    fn file_names_cannot_use_fullwidth_or_reversed_suffixes_to_hide_code() {
        for name in [
            "report.pdf.exe",
            "image.jpeg.js",
            "draft.pdf.ＥＸＥ",
            "report.pdf.exe  ",
            "image.lnk.png",
        ] {
            let result = assess(name, "", None, PredictionMode::HighConfidence);
            assert!(
                result.reasons.contains(&"fileDoubleExtension"),
                "{name} {result:?}"
            );
            assert_eq!(result.level, Level::High);
        }
        for name in ["קובץ.jpg", "family.photo.jpg", "archive.tar.gz"] {
            let result = assess(name, "", None, PredictionMode::HighConfidence);
            assert_eq!(result.reasons, ["fileUnverified"]);
        }
    }

    #[test]
    fn model_inference_uses_each_selected_mode() {
        // One fixture between the model thresholds and one below both.
        // Less conservative modes suggest a type without clearing the warning.
        for (input, expected) in [
            (
                "this <- function(x) { print(hello); return false; }\n",
                ["text/plain", "text/x-R", "text/x-R"],
            ),
            (
                "alpha beta gamma delta\n\n123 456\n/* new */\n",
                ["text/plain", "text/plain", "text/x-c"],
            ),
        ] {
            let path = temp_file("bin", input.as_bytes());
            let results = [
                PredictionMode::HighConfidence,
                PredictionMode::MediumConfidence,
                PredictionMode::BestGuess,
            ]
            .map(|mode| assess("input", "", Some(&path), mode));
            fs::remove_file(path).unwrap();
            for (result, expected_type) in results.iter().zip(expected) {
                assert_eq!(result.detected_type.as_deref(), Some(expected_type));
                assert!(result.reasons.contains(&"fileLowConfidence"));
                assert_ne!(result.level, Level::Low);
            }
        }
    }

    #[test]
    fn a_short_text_heuristic_does_not_enable_automatic_previews() {
        let path = temp_file("txt", b"hi");
        for mode in [
            PredictionMode::HighConfidence,
            PredictionMode::MediumConfidence,
            PredictionMode::BestGuess,
        ] {
            let result = assess("note.txt", "text/plain", Some(&path), mode);
            assert_eq!(result.level, Level::Unknown);
            assert!(result.reasons.contains(&"fileLowConfidence"));
        }
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn image_and_video_types_are_detected_from_content() {
        let png = include_bytes!("../../../../assets/images/icon.png");
        let png_path = temp_file("png", png);
        let identified = identify(
            File::open(&png_path).unwrap(),
            PredictionMode::HighConfidence,
        )
        .unwrap();
        assert!(matches!(
            identified.debug_info(),
            Some(magika::DebugInfo::Resolvers)
        ));
        let image = assess(
            "photo.png",
            "image/png",
            Some(&png_path),
            PredictionMode::HighConfidence,
        );
        fs::remove_file(&png_path).unwrap();
        assert_eq!(image.detected_type.as_deref(), Some("image/png"));
        assert!(!reasons(&image).contains(&"fileMimeMismatch"));
        assert!(!reasons(&image).contains(&"fileExtensionMismatch"));

        let mp4 = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2";
        let video_path = temp_file("mp4", mp4);
        let video = assess(
            "clip.mp4",
            "video/mp4",
            Some(&video_path),
            PredictionMode::HighConfidence,
        );
        fs::remove_file(&video_path).unwrap();
        assert_eq!(video.detected_type.as_deref(), Some("video/mp4"));
        assert!(!reasons(&video).contains(&"fileMimeMismatch"));
    }

    #[test]
    fn mismatched_and_double_extensions_are_reported() {
        let png = include_bytes!("../../../../assets/images/icon.png");
        let path = temp_file("bin", png);
        let report = assess(
            "photo.exe",
            "image/png",
            Some(&path),
            PredictionMode::HighConfidence,
        );
        assert!(reasons(&report).contains(&"fileDangerousExtension"));
        assert!(reasons(&report).contains(&"fileExtensionMismatch"));

        let report = assess(
            "photo.png",
            "audio/mpeg",
            Some(&path),
            PredictionMode::HighConfidence,
        );
        assert!(reasons(&report).contains(&"fileMimeMismatch"));
        fs::remove_file(path).unwrap();

        let report = assess(
            "invoice.exe.png",
            "image/png",
            None,
            PredictionMode::HighConfidence,
        );
        assert!(reasons(&report).contains(&"fileDoubleExtension"));
    }

    #[test]
    fn metadata_only_missing_and_non_regular_files_are_not_verified() {
        let metadata = assess(
            "photo.png",
            "image/png",
            None,
            PredictionMode::HighConfidence,
        );
        assert_eq!(metadata.level, Level::Unknown);
        assert!(reasons(&metadata).contains(&"fileUnverified"));

        let missing = assess(
            "photo.png",
            "image/png",
            Some("this-file-does-not-exist-guardian-angel"),
            PredictionMode::HighConfidence,
        );
        assert_eq!(missing.level, Level::Unknown);
        assert!(reasons(&missing).contains(&"fileUnavailable"));

        let directory = std::env::temp_dir();
        let report = assess(
            "folder.png",
            "image/png",
            Some(directory.to_string_lossy().as_ref()),
            PredictionMode::BestGuess,
        );
        assert!(reasons(&report).contains(&"fileUnavailable"));
    }

    #[test]
    fn suspicious_active_and_invisible_names_are_flagged_without_echoing_them() {
        let report = assess(
            "invoice.html",
            "text/html",
            None,
            PredictionMode::HighConfidence,
        );
        assert!(reasons(&report).contains(&"fileActiveContent"));
        let report = assess(
            "photo\u{202e}gpj.exe",
            "application/octet-stream",
            None,
            PredictionMode::BestGuess,
        );
        assert!(reasons(&report).contains(&"fileInvisible"));
        assert!(reasons(&report).contains(&"fileDangerousExtension"));
        assert!(report.detected_type.is_none());
    }

    #[test]
    fn mime_parameters_and_known_aliases_are_normalized() {
        assert_eq!(
            normalized_mime(" Video/X-Matroska ; codecs=foo "),
            "video/x-matroska"
        );
        assert!(mime_aliases("video/x-matroska", "video/matroska"));
        assert!(mime_aliases("image/jpg", "image/jpeg"));
        assert!(!mime_aliases("video/mp4", "audio/mpeg"));
    }

    #[test]
    fn unknown_payload_never_clears_assessment_across_prediction_modes() {
        let mut bytes = Vec::with_capacity(2048);
        let mut value = 0x9e37_79b9_u32;
        for _ in 0..2048 {
            value ^= value << 13;
            value ^= value >> 17;
            value ^= value << 5;
            bytes.push(value as u8);
        }
        let path = temp_file("dat", &bytes);
        let reports = [
            assess(
                "payload.dat",
                "application/octet-stream",
                Some(&path),
                PredictionMode::HighConfidence,
            ),
            assess(
                "payload.dat",
                "application/octet-stream",
                Some(&path),
                PredictionMode::MediumConfidence,
            ),
            assess(
                "payload.dat",
                "application/octet-stream",
                Some(&path),
                PredictionMode::BestGuess,
            ),
        ];
        fs::remove_file(path).unwrap();
        for report in &reports {
            assert_ne!(report.level, Level::Low, "{report:?}");
            assert!(!report.reasons.is_empty(), "{report:?}");
        }
    }

    #[test]
    fn no_follow_open_rejects_symlinks_and_devices() {
        let path = temp_file("txt", b"hello");
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let link = Path::new(&path).with_extension("link");
            symlink(&path, &link).unwrap();
            assert!(open_regular_file(&link).is_none());
            fs::remove_file(link).unwrap();
        }
        assert!(open_regular_file(Path::new(&path)).is_some());
        fs::remove_file(path).unwrap();
    }
}
