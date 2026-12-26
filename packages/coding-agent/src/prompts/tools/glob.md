Glob files/dirs: `;`-separated paths or internal URLs (local://*.md); default workspace root. Newest-first by directory; dirs end `/`.
`gitignore` and `hidden` default true; ignored dotfiles need `gitignore: false`. A `!glob` entry excludes files and folders below the searched paths (`src/**/*.ts;!**/*.test.ts`).
`{a,b}` alternates; braces without a comma are literal. No backslash escapes: write `[*]`, `[?]`, `[[]` to match those characters.
{% if eagerDelegation or hasFind %}
{% if hasFind %}Behavior search → `find`.{% endif %}
{% if eagerDelegation %}Multi-round discovery → {% if scoutAvailable %}Task + scout{% else %}Task{% endif %}.{% endif %}
{% endif %}
