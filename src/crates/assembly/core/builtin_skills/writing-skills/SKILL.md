---
name: writing-skills
description: Author or repair an explicitly requested skill, including discovery and activation behavior.
group: creation
---

# Writing Skills

1. Give the skill one purpose and a distinctive lowercase slug. Match the `name` frontmatter to the directory. Describe the trigger and exclusions in `description`; keep the main body short enough to load on activation and keep only resources the body actually references.
2. Ground commands and capabilities in the owning repository or host. Record provenance, pinned revisions, digests, and notices for every third-party file; use no assets with ambiguous licensing. Do not install a helper ecosystem by default.
3. Check a trigger case, a plausible non-trigger case, and activation of the selected skill from the correct source. Ensure discovery doesn't read bodies, an override doesn't modify its lower-priority source, and unrelated skills aren't loaded or changed.
