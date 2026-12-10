//! Built-in frontier model pricing table, model slug normalization, and token cost accounting.

use crate::config::{ModelPricing, TokenRates};

pub const DEFAULT_LONG_CONTEXT_ABOVE: u64 = 272_000;

struct PricingRow {
    slug: &'static str,
    standard: TokenRates,
    long: Option<TokenRates>,
    long_above: Option<u64>,
}

const fn flat(slug: &'static str, inp: f64, cached: f64, write: f64, out: f64) -> PricingRow {
    PricingRow {
        slug,
        standard: TokenRates::per_million(inp, cached, write, out),
        long: None,
        long_above: None,
    }
}

const fn tiered(
    slug: &'static str,
    std_rates: (f64, f64, f64, f64),
    long_rates: (f64, f64, f64, f64),
    long_above: Option<u64>,
) -> PricingRow {
    PricingRow {
        slug,
        standard: TokenRates::per_million(std_rates.0, std_rates.1, std_rates.2, std_rates.3),
        long: Some(TokenRates::per_million(
            long_rates.0,
            long_rates.1,
            long_rates.2,
            long_rates.3,
        )),
        long_above,
    }
}

const BUILTIN_PRICING: &[PricingRow] = &[
    // OpenAI GPT-6 / GPT-5 series
    tiered("gpt-6.2-astra", (8.0, 0.40, 10.0, 40.0), (16.0, 0.80, 20.0, 60.0), None),
    tiered("gpt-6.2-sol", (2.0, 0.10, 2.50, 10.0), (4.0, 0.20, 5.0, 15.0), None),
    tiered("gpt-6.1-sol", (2.0, 0.10, 2.50, 10.0), (4.0, 0.20, 5.0, 15.0), None),
    tiered("gpt-6.1-terra", (1.0, 0.05, 1.25, 5.0), (2.0, 0.10, 2.50, 7.50), None),
    tiered("gpt-6-astra", (10.0, 1.0, 12.50, 50.0), (20.0, 2.0, 25.0, 75.0), None),
    tiered("gpt-6-sol", (2.0, 0.20, 2.50, 10.0), (4.0, 0.40, 5.0, 15.0), None),
    tiered("gpt-6-luna", (0.10, 0.01, 0.125, 0.50), (0.20, 0.02, 0.25, 0.75), None),
    tiered("gpt-5.6-sol", (4.0, 0.40, 5.0, 20.0), (8.0, 0.80, 10.0, 30.0), None),
    tiered("gpt-5.6-terra", (2.0, 0.20, 2.50, 12.0), (4.0, 0.40, 5.0, 18.0), None),
    tiered("gpt-5.6-luna", (0.20, 0.02, 0.25, 1.20), (0.40, 0.04, 0.50, 1.80), None),
    flat("gpt-5.4", 2.50, 0.25, 2.50, 15.0),
    flat("gpt-5.3-codex", 1.75, 0.175, 1.75, 14.0),
    flat("gpt-5.2", 1.75, 0.175, 1.75, 14.0),
    flat("gpt-5", 1.25, 0.125, 1.25, 10.0),
    // Anthropic Claude
    flat("claude-fable-5-2", 8.0, 0.20, 10.0, 40.0),
    flat("claude-fable-5-1", 10.0, 0.25, 12.50, 50.0),
    flat("claude-fable-5", 10.0, 1.0, 12.50, 50.0),
    flat("claude-opus-5-5", 4.0, 0.20, 5.0, 20.0),
    flat("claude-opus-5", 5.0, 0.50, 6.25, 25.0),
    flat("claude-opus-4-8", 5.0, 0.50, 6.25, 25.0),
    flat("claude-opus-4-7", 5.0, 0.50, 6.25, 25.0),
    flat("claude-opus-4-6", 5.0, 0.50, 6.25, 25.0),
    flat("claude-opus-4-5", 5.0, 0.50, 6.25, 25.0),
    flat("claude-sonnet-5-5", 2.0, 0.20, 2.50, 10.0),
    flat("claude-sonnet-5", 2.0, 0.20, 2.50, 10.0),
    flat("claude-sonnet-4-6", 3.0, 0.30, 3.75, 15.0),
    flat("claude-sonnet-4-5", 3.0, 0.30, 3.75, 15.0),
    tiered(
        "claude-haiku-5-5",
        (0.10, 0.01, 0.125, 0.50),
        (0.50, 0.05, 0.625, 2.50),
        Some(100_000),
    ),
    flat("claude-haiku-4-5", 1.0, 0.10, 1.25, 5.0),
    // Google Gemini
    flat("gemini-4-neon", 3.00, 0.15, 3.00, 15.00),
    flat("gemini-4-hydrogen", 1.50, 0.075, 1.50, 7.50),
    flat("gemini-4-carbon", 2.00, 0.10, 2.00, 10.00),
    flat("gemini-4-argon", 2.00, 0.10, 2.00, 10.00),
    tiered(
        "gemini-2.5-pro",
        (1.25, 0.125, 1.25, 10.0),
        (2.50, 0.25, 2.50, 15.0),
        Some(200_000),
    ),
    flat("gemini-2.5-flash", 0.30, 0.03, 0.30, 2.50),
    flat("gemini-2.5-flash-lite", 0.10, 0.01, 0.10, 0.40),
    // DeepSeek, Kimi, Qwen, GLM, MiniMax, Mistral, Grok
    flat("deepseek-v4-pro", 0.66, 0.022, 0.66, 1.98),
    flat("deepseek-v4.1-flash", 0.15, 0.003, 0.15, 0.60),
    flat("deepseek-v4-flash", 0.15, 0.003, 0.15, 0.60),
    flat("deepseek-chat", 0.28, 0.028, 0.28, 0.42),
    flat("deepseek-reasoner", 0.28, 0.028, 0.28, 0.42),
    flat("kimi-k3.1-pro", 2.00, 0.20, 2.00, 10.00),
    flat("kimi-k3", 2.00, 0.20, 3.00, 10.00),
    flat("kimi-k2.7-code", 0.60, 0.10, 0.60, 3.50),
    flat("kimi-k2.6", 0.60, 0.10, 0.60, 3.00),
    flat("qwen3.8-max", 2.00, 0.25, 2.50, 6.00),
    flat("qwen3.8-flash", 0.15, 0.016, 0.20, 0.47),
    flat("glm-5.3", 1.40, 0.26, 1.40, 4.40),
    flat("glm-5", 1.00, 0.20, 1.00, 3.20),
    flat("glm-4.7", 0.60, 0.11, 0.60, 2.20),
    tiered(
        "minimax-m3",
        (0.30, 0.06, 0.30, 1.20),
        (0.60, 0.12, 0.60, 2.40),
        Some(512_000),
    ),
    flat("minimax-m3.1-flash", 0.15, 0.015, 0.15, 0.60),
    flat("mistral-large-4", 0.70, 0.07, 0.70, 2.10),
    flat("gpt-oss-120b", 0.15, 0.075, 0.15, 0.60),
    tiered(
        "grok-4.7",
        (2.00, 0.50, 2.00, 6.00),
        (4.00, 1.00, 4.00, 12.00),
        Some(200_000),
    ),
    flat("grok-4", 3.00, 0.75, 3.00, 15.00),
];

/// Strip gateway / provider prefixes and account suffixes to match built-in pricing tables.
///
/// Examples:
/// - `gw-gpt-6-astra` -> `gpt-6-astra`
/// - `acme/gpt-6.2-astra` -> `gpt-6.2-astra`
/// - `my-gw-claude-opus-5-5@team-a` -> `claude-opus-5-5`
pub fn base_model(model: &str) -> String {
    let without_account = model.split('@').next().unwrap_or("");
    let slug = without_account
        .rsplit('/')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("");
    let low = slug.to_ascii_lowercase();
    if BUILTIN_PRICING.iter().any(|row| row.slug == low) {
        return low;
    }
    for fam in [
        "claude-",
        "gemini-",
        "deepseek-",
        "kimi-",
        "qwen",
        "glm-",
        "minimax-",
        "grok-",
    ] {
        if let Some(pos) = low.find(fam) {
            return low[pos..].to_string();
        }
    }
    BUILTIN_PRICING
        .iter()
        .filter(|row| low.ends_with(&format!("-{}", row.slug)))
        .max_by_key(|row| row.slug.len())
        .map(|row| row.slug.to_string())
        .unwrap_or_else(|| slug.to_string())
}

/// Look up built-in pricing for a model name.
pub fn builtin_pricing(model: &str) -> Option<ModelPricing> {
    let norm = base_model(model).to_ascii_lowercase();
    BUILTIN_PRICING
        .iter()
        .find(|row| row.slug == norm)
        .map(|row| ModelPricing {
            standard: row.standard.clone(),
            long: row.long.clone(),
            long_above: row.long_above,
        })
}

/// Token usage reported by a normalized provider response.
#[derive(Debug, Clone, Default)]
pub struct TurnUsage {
    /// Provider total, or the sum of the reported components. None means no token receipt
    /// (not a zero-token call and never a context-size estimate).
    pub total_tokens: Option<u64>,
    pub cached_tokens_available: bool,
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub cache_write_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    /// Provider-reported USD cost (e.g. OpenRouter `usage.cost`), used when no table rate exists.
    pub reported_cost_usd: Option<f64>,
}

/// Compute USD cost for one model call given optional config override + built-in pricing.
/// Returns `Some(cost)` if known, `None` if unknown (never fabricates a wrong cost).
pub fn compute_cost_usd(
    model: &str,
    override_pricing: Option<&ModelPricing>,
    usage: &TurnUsage,
) -> Option<f64> {
    let resolved = override_pricing
        .cloned()
        .or_else(|| builtin_pricing(model));
    if let Some(pr) = resolved {
        let long_cutoff = pr.long_above.unwrap_or(DEFAULT_LONG_CONTEXT_ABOVE);
        let rate = match (&pr.long, usage.input_tokens > long_cutoff) {
            (Some(long), true) => long,
            _ => &pr.standard,
        };
        let plain = usage
            .input_tokens
            .saturating_sub(usage.cached_tokens)
            .saturating_sub(usage.cache_write_tokens);
        let cost = (plain as f64) * rate.input
            + (usage.cached_tokens as f64) * rate.cached_input
            + (usage.cache_write_tokens as f64) * rate.effective_cache_write()
            + (usage.output_tokens as f64) * rate.output;
        return Some(cost);
    }
    usage.reported_cost_usd
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_gateway_and_provider_prefixes() {
        assert_eq!(base_model("acme/gpt-6.2-astra"), "gpt-6.2-astra");
        assert_eq!(base_model("gw-gpt-6-astra"), "gpt-6-astra");
        assert_eq!(
            base_model("my-gateway-claude-opus-5-5@team-a"),
            "claude-opus-5-5"
        );
        assert_eq!(base_model("deepseek/deepseek-reasoner:free"), "deepseek-reasoner");
    }

    #[test]
    fn computes_tiered_long_context_pricing() {
        let standard = TurnUsage {
            input_tokens: 100_000,
            cached_tokens: 80_000,
            cache_write_tokens: 0,
            output_tokens: 1_000,
            ..Default::default()
        };
        let cost_std = compute_cost_usd("gpt-6.2-astra", None, &standard).unwrap();
        // plain=20k * 8/1e6 = 0.16, cached=80k * 0.40/1e6 = 0.032, out=1k * 40/1e6 = 0.04 => 0.232
        assert!((cost_std - 0.232).abs() < 1e-9);

        let long = TurnUsage {
            input_tokens: 300_000,
            cached_tokens: 0,
            cache_write_tokens: 0,
            output_tokens: 0,
            ..Default::default()
        };
        let cost_long = compute_cost_usd("gpt-6.2-astra", None, &long).unwrap();
        // 300k * 16/1e6 = 4.80
        assert!((cost_long - 4.80).abs() < 1e-9);
    }
}
