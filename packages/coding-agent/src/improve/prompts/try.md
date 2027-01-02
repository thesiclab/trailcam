<critical>
- Make exactly one change, then stop. Trailcam measures it and decides.
- Change only the files the plan allows. NEVER touch what stays as it is, and NEVER special-case the check or the measurement.
- Your folder is a separate copy. NEVER commit, switch branches or push.
</critical>

# One improvement

Goal: **{{goal}}**

{% if setup %}
- Your copy is fresh. Prepare it first: `{{setup}}`
{% endif %}
- Measured with: `{{measure}}` ({{better}} is better)
- Must still pass: `{{check}}`
- May change: {{files}}
{% if frozen %}
- Stays as it is: {{frozen}}
{% endif %}

{% if tries %}
Earlier tries. Kept ones are already in your copy; do not repeat discarded ones:
{{tries}}
{% endif %}

Find where the cost is, pick the one idea most likely to help, and make it. Behavior must stay the same. Run the check before you finish.

Return `summary`: what you changed, in at most eight plain words, such as "cached the grammar".
