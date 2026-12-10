"""Check added public examples in a git diff (-U0 --output-indicator-new='>').

The repository hygiene check owns secret/key detection. This extra policy is
for literal machine-specific values in public docs and CI, not general code.
"""
import ipaddress
import re
import sys

# In prose a dotted quad might also be a four-component version. Permit
# loopback, wildcard binds and the IETF documentation ranges in examples.
ADDRESSES = re.compile(
    r"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)"
    r"|(?<=\[)[0-9a-fA-F:]*:[0-9a-fA-F:.]+(?=\])"
    r"|(?<![\w:])(?=[0-9a-fA-F:]*\d)(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(?![\w:])"
)
DOC_NETS = tuple(map(ipaddress.ip_network, (
    "192.0.2.0/24", "198.51.100.0/24", "203.0.113.0/24", "2001:db8::/32",
)))
HOME = re.compile(
    r"(?:[a-z]:[/\\]+users[/\\]+|(?<![\w./-])/(?:users|home|(?:mnt/)?[a-z]/users)/)[\w.-]+",
    re.IGNORECASE,
)
URL_HOST = re.compile(
    r"(?:https?|wss?|ssh)://(?:[\w.-]+@)?([a-z\d-]+(?:\.[a-z\d-]+)*)"
    r"(?=[:/?#\s\x60'\"<>)]|$)", re.IGNORECASE,
)
SSH_HOST = re.compile(
    r"(?:^|\x60)\s*(?:\$\s+)?(?:ssh|Host|HostName)\s+"
    r"(?:[\w.-]+@)?([a-zA-Z\d][\w.-]*)(?=[\s\x60]|$)"
)


def private_value(line):
    if HOME.search(line):
        return "personal path"
    for literal in ADDRESSES.findall(line):
        try:
            address = ipaddress.ip_address(literal)
        except ValueError:
            continue
        if not (address.is_loopback or address.is_unspecified or any(address in net for net in DOC_NETS)):
            return "literal IP address"
    for host in URL_HOST.findall(line) + SSH_HOST.findall(line):
        host = host.lower()
        if host != "localhost" and ("." not in host or host.endswith((".local", ".lan", ".internal"))):
            return "machine alias"
    return None


def check(patch):
    filename, number, failures = "", 0, 0
    for line in patch:
        if line.startswith("+++ "):
            filename = line[4:].strip().removeprefix("b/")
        elif line.startswith("@@ "):
            number = int(re.match(r"@@ -[\d,]+ \+(\d+)", line)[1])
        elif line.startswith(">"):
            reason = private_value(line[1:])
            if reason:
                # Never echo the match; quote untrusted filenames on one line.
                print(f"Privacy guard: {ascii(filename)}:{number}: {reason}", file=sys.stderr)
                failures += 1
            number += 1
    return bool(failures)


if __name__ == "__main__":
    sys.exit(check(sys.stdin))
