pub fn production_endpoint() -> &'static str {
    "https://api.openbitfun.com/production"
}

#[cfg(test)]
pub(crate) fn test_helper_endpoint() -> &'static str {
    "https://api.openbitfun.com/helper"
}

#[cfg(test)]
mod tests {
    #[test]
    fn test_only_endpoint() {
        let _ = "https://api.openbitfun.com/test-module";
    }
}

pub fn production_after_tests() -> &'static str {
    "https://api.openbitfun.com/after-tests"
}
