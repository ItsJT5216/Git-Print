# Minimal rendering fixes

Compared with the pre-PR #6 baseline (`f7fc772`):

- Preserve multiline/backtick code, including quoted examples, literal HTML, links, and `Severity:` lines.
- Handle attributes without swallowing following text; convert attributed emphasis and list items correctly.
- Keep spaces around raw `<code>`; remove empty icon tags without leaving Markdown markers.
- Use GitHub's `body_text` to remove invisible wrappers before deciding whether a comment is empty, including badge-only cards.

The three original defects and all five pasted-review examples pass focused tests. The existing expanded render fixture passes. Source-to-HTML matching and the entity table are removed.

This is not full PR #6 compatibility: 130/184 original cleanup assertions pass; 54 still fail, covering complex raw HTML conversion, duplicate wrapper visibility, nested links, and Markdown block boundaries. None of those failures is new versus the baseline. Replay of 11 saved PRs leaves eight unchanged; three change in HTML/code cleanup and severity labels. Replay is a compatibility check, not proof of complete correctness.
