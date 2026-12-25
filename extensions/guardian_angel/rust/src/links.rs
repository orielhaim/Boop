use crate::{Assessment, Level, invisible_risk};
use percent_encoding::percent_decode_str;
use rapidfuzz::distance::osa;
use unicode_security::{MixedScript, skeleton};
use url::{Host, Url};

// Familiar names are comparison anchors only. A match never overrides any
// other signal, and none of these domains is treated as trusted.
const DOMAINS: &[&str] = &[
    "apple.com",
    "amazon.com",
    "binance.com",
    "bitcoin.org",
    "coinbase.com",
    "discord.com",
    "dropbox.com",
    "facebook.com",
    "github.com",
    "gmail.com",
    "google.com",
    "icloud.com",
    "instagram.com",
    "linkedin.com",
    "microsoft.com",
    "netflix.com",
    "office.com",
    "orielhaim.com",
    "outlook.com",
    "paypal.com",
    "proton.me",
    "signal.org",
    "spotify.com",
    "telegram.org",
    "tiktok.com",
    "twitter.com",
    "whatsapp.com",
    "yahoo.com",
    "youtube.com",
];

fn domain(host: &str) -> &str {
    psl::domain_str(host).unwrap_or(host)
}

fn clean_host(host: &str) -> &str {
    host.trim_end_matches('.')
        .strip_prefix("www.")
        .unwrap_or(host.trim_end_matches('.'))
}

fn different_label(label: &str, url: &Url, host: &str) -> bool {
    let label = label.trim();
    if label.is_empty() || label == url.as_str() {
        return false;
    }
    let site = domain(host);
    // Use a displayed URL as the reference even for domains we have never
    // seen. A change of subdomain can matter on multi-tenant services.
    for word in label.split_whitespace().take(32) {
        let word = word.trim_matches(['(', ')', '[', ']', '<', '>', ',', '.', '!', '"']);
        let lower = word.to_ascii_lowercase();
        let is_url = lower.starts_with("https://") || lower.starts_with("http://");
        if !is_url && (!word.contains('.') || word.contains('@')) {
            continue;
        }
        let candidate = if is_url {
            Url::parse(word)
        } else {
            Url::parse(&format!("https://{word}"))
        };
        let Ok(candidate) = candidate else { continue };
        let Some(shown) = candidate.host_str() else {
            continue;
        };
        if !is_url && !psl::suffix(shown.as_bytes()).is_some_and(|suffix| suffix.is_known()) {
            continue;
        }
        if clean_host(shown) != clean_host(host)
            || (is_url && candidate.scheme() == "https" && url.scheme() != "https")
            || (candidate.port().is_some() && candidate.port() != url.port())
        {
            return true;
        }
    }
    DOMAINS.iter().any(|known| {
        let name = known.split('.').next().unwrap_or_default();
        label.eq_ignore_ascii_case(name) && site != *known
    })
}

fn inspect_domain(host: &str, report: &mut Assessment) {
    let site = domain(host);
    let (unicode, status) = idna::domain_to_unicode(host);
    if status.is_err() || host.len() > 253 || host.split('.').any(|l| l.is_empty() || l.len() > 63)
    {
        report.flag(Level::Caution, "linkMalformed");
        return;
    }
    if !host.contains('.') || host.ends_with(".local") || host.ends_with(".localhost") {
        report.flag(Level::Caution, "linkLocal");
    }
    if host.split('.').count() >= 6 || host.len() > 96 {
        report.flag(Level::Caution, "linkComplex");
    }
    for label in unicode.split('.').filter(|l| !l.is_ascii()) {
        if !label.is_single_script() {
            report.flag(Level::Caution, "linkMixedScripts");
        }
        if skeleton(label).all(|c| c.is_ascii_alphanumeric() || c == '-') {
            report.flag(Level::High, "linkConfusable");
        }
    }

    let prefix = host
        .strip_suffix(site)
        .unwrap_or_default()
        .trim_end_matches('.');
    // Catches e.g. accounts.example.co.uk.other.net, without reacting to
    // ordinary single-label prefixes like mail or login.
    if prefix.contains('.') && psl::domain(prefix.as_bytes()).is_some_and(|d| d.suffix().is_known())
    {
        report.flag(Level::High, "linkImpersonation");
    }
    let ascii_name = site.split('.').next().unwrap_or_default();
    let name = idna::domain_to_unicode(ascii_name).0;
    let length = name.chars().count();
    let shape: String = skeleton(&name).map(|ch| ch.to_ascii_lowercase()).collect();
    for known in DOMAINS {
        if site == *known {
            continue;
        }
        let reference = known.split('.').next().unwrap_or_default();
        if name == reference {
            // A different suffix can also be a legitimate regional domain.
            report.flag(Level::Caution, "linkSimilarDomain");
        } else if skeleton(reference)
            .map(|ch| ch.to_ascii_lowercase())
            .eq(shape.chars())
        {
            report.flag(Level::High, "linkConfusable");
        } else if length.abs_diff(reference.len()) <= 1
            && reference.len() >= 5
            && osa::distance(name.chars(), reference.chars()) == 1
        {
            report.flag(Level::Caution, "linkSimilarDomain");
        } else if name.split('-').any(|part| part == reference)
            || prefix.split('.').any(|part| part == reference)
        {
            report.flag(Level::Caution, "linkImpersonation");
        }
    }
}

pub(crate) fn assess(raw: &str, label: Option<&str>) -> Assessment {
    let mut report = Assessment::default();
    if raw.len() > 8192 || label.is_some_and(|s| s.len() > 8192) {
        report.flag(Level::Caution, "linkComplex");
        return report;
    }
    if let Some(level) = invisible_risk(raw).max(label.and_then(invisible_risk)) {
        report.flag(level, "linkInvisible");
    }
    let decoded = percent_decode_str(raw).decode_utf8_lossy();
    if decoded != raw
        && let Some(level) = invisible_risk(&decoded)
    {
        report.flag(level, "linkInvisible");
    }
    if raw.contains('\\')
        || raw.trim() != raw
        || raw.contains("%25")
        || raw.matches('%').count() > 12 && raw.matches('%').count() * 5 > raw.len()
    {
        report.flag(Level::Caution, "linkObfuscated");
    }
    let Ok(url) = Url::parse(raw) else {
        report.flag(Level::Caution, "linkMalformed");
        return report;
    };
    match url.scheme() {
        "https" => {}
        "http" => report.flag(Level::Caution, "linkUnencrypted"),
        "mailto" | "tel" => {
            if label.is_some_and(|s| s.contains('@') && !s.eq_ignore_ascii_case(url.path())) {
                report.flag(Level::High, "linkLabelMismatch");
            }
            return report;
        }
        "javascript" | "data" | "vbscript" | "file" | "intent" | "content" | "blob" | "jar" => {
            report.flag(Level::High, "linkDangerousScheme");
            return report;
        }
        _ => {
            report.flag(Level::Caution, "linkOtherScheme");
            return report;
        }
    }
    let authority = raw
        .split_once("://")
        .map(|(_, tail)| tail.split(['/', '?', '#']).next().unwrap_or_default());
    if authority.is_none_or(|s| s.is_empty() || s.contains('%')) {
        report.flag(Level::Caution, "linkObfuscated");
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || authority.is_some_and(|s| s.contains('@'))
    {
        report.flag(Level::High, "linkCredentials");
    }
    if url.port().is_some() {
        report.flag(Level::Caution, "linkPort");
    }
    let Some(host) = url.host_str().map(|s| s.trim_end_matches('.')) else {
        report.flag(Level::Caution, "linkMalformed");
        return report;
    };
    if host.len() <= 253 {
        report.host = Some(host.to_string());
    }
    if matches!(url.host(), Some(Host::Domain(_))) {
        inspect_domain(host, &mut report);
    } else {
        report.flag(Level::Caution, "linkAddress");
        if authority.is_some_and(|s| !s.to_ascii_lowercase().contains(host)) {
            report.flag(Level::High, "linkObfuscated");
        }
    }
    if label.is_some_and(|shown| different_label(shown, &url, host)) {
        report.flag(Level::High, "linkLabelMismatch");
    }
    for (_, value) in url.query_pairs().take(32) {
        if let Ok(destination) = Url::parse(&value)
            && destination
                .host_str()
                .is_some_and(|other| domain(other) != domain(host))
        {
            report.flag(Level::Caution, "linkRedirect");
            break;
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_urls_include_a_canonical_host_and_no_guarantee() {
        for (url, label) in [
            ("https://example.org/read?foo=1", "Read more"),
            ("https://www.example.co.uk/a", "example.co.uk"),
            ("https://docs.github.com/", "Docs"),
            ("https://שלום.co.il/", "שלום"),
            ("https://xn--bcher-kva.de/", "bücher.de"),
            ("mailto:hello@example.org", "hello@example.org"),
            ("tel:+1234567", "Call"),
        ] {
            let result = assess(url, Some(label));
            assert_eq!(result.level, Level::Low, "{url}: {result:?}");
        }
        assert_eq!(
            assess("https://BÜCHER.de", None).host.as_deref(),
            Some("xn--bcher-kva.de")
        );
    }

    #[test]
    fn checks_registrable_domains_and_what_the_reader_saw() {
        for (url, label, reason) in [
            ("https://example.co.uk.bad.test", None, "linkImpersonation"),
            ("https://paypal.com.example.org/", None, "linkImpersonation"),
            ("https://paypal-account.xyz/", None, "linkImpersonation"),
            ("https://payapl.com", None, "linkSimilarDomain"),
            ("https://g00gle.com", None, "linkConfusable"),
            ("https://аррӏе.com", None, "linkConfusable"),
            ("https://раypal.com", None, "linkMixedScripts"),
            ("https://xn--pple-43d.com", None, "linkConfusable"),
            (
                "https://login.example.org",
                Some("https://login.example.com"),
                "linkLabelMismatch",
            ),
            (
                "https://foo.github.io",
                Some("bar.github.io"),
                "linkLabelMismatch",
            ),
            ("https://foo.test", Some("PayPal"), "linkLabelMismatch"),
            (
                "http://example.org",
                Some("https://example.org"),
                "linkLabelMismatch",
            ),
        ] {
            let result = assess(url, label);
            assert!(result.reasons.contains(&reason), "{url}: {result:?}");
        }
    }

    #[test]
    fn detects_opaque_authority_controls_encoding_and_protocols() {
        for (url, reason) in [
            ("https://alice:example.com@bad.test", "linkCredentials"),
            ("https://example.org:8443/", "linkPort"),
            ("https://0x7f000001", "linkObfuscated"),
            ("http://[::1]", "linkAddress"),
            ("https://example.org/%E2%80%AEabc", "linkInvisible"),
            ("https://exam\u{200b}ple.org", "linkInvisible"),
            ("https://%65xample.org", "linkObfuscated"),
            (
                "https://example.org/?url=https%3A%2F%2Fother.com",
                "linkRedirect",
            ),
            ("https://a.b.c.d.e.example.org", "linkComplex"),
            ("https://", "linkMalformed"),
            ("http://example.org/", "linkUnencrypted"),
            ("javascript:alert(1)", "linkDangerousScheme"),
            ("data:text/plain,hello", "linkDangerousScheme"),
            ("intent://example.org", "linkDangerousScheme"),
            ("myapp://foo", "linkOtherScheme"),
            ("https://localhost", "linkLocal"),
        ] {
            let result = assess(url, None);
            assert!(result.reasons.contains(&reason), "{url}: {result:?}");
        }
        assert_eq!(
            assess("https://example.org", Some("ex\u{202e}ample")).level,
            Level::High
        );
        assert!(assess(&"a".repeat(8193), None).host.is_none());
    }
}
