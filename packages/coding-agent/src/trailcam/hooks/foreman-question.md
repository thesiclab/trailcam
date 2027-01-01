{% if person %}
What the person last asked the agent:
<person>
{{person}}
</person>
{% endif %}
<request>
The check: {{check}}
Applied to: {{target}}
The failure it would catch, and how bad that would be: {{failure}}
Minutes it adds: {{minutes}}
What already checks this: {{covered}}
{% if files %}
New test files: {{files}}
{% endif %}
</request>

Is this check worth it? One line: do it, smaller or skip it, a colon, and the reason.
