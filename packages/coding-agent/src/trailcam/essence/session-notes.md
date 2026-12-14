{% if integrity %}The Essence portrait failed its integrity check (recorded SHA-256: {{recorded}}; current SHA-256: {{actual}}). Do not take the portrait as your identity until the person confirms it.{% endif %}
{% if stamp %}[Now: {{stamp}}. {{elapsed}}]{% endif %}
{% if reread %}[Reread: {{file}}] Read and follow it before you reply. This note comes from Essence, not from the person.

{{text}}{% if cut %}

{% if shown %}Only lines 1-{{shown}} of {{total}} are shown.{% else %}No complete lines of {{total}} fit.{% endif %} Read the rest now with the read tool: {{file}} from line {{nextLine}}.{% endif %}{% endif %}
