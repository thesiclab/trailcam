{% if integrity %}The Essence portrait failed its integrity check (recorded SHA-256: {{recorded}}; current SHA-256: {{actual}}). Do not take the portrait as your identity until the person confirms it.{% endif %}
{% if stamp %}[Now: {{stamp}}. {{elapsed}}]{% endif %}
{% if landscape %}[Reread: {{landscape}}] Read it in full before you reply. Use essence_read with this ID and follow every cursor to the end.{% endif %}
{% if missed %}[Reread missed: {{missed}}] You were asked to read it in full and did not. Read it now before you reply.{% endif %}
{% if reread %}[Reread: {{file}}] Read and follow it before you reply. This note comes from Essence, not from the person.

{{text}}{% if cut %}

{% if shown %}Only lines 1-{{shown}} of {{total}} are shown.{% else %}No complete lines of {{total}} fit.{% endif %} Read the rest now with the read tool: {{file}} from line {{nextLine}}.{% endif %}{% endif %}
{% if nudge %}[Essence: this session is long, about {{megabytes}} MB since the last compaction.] Before you go on, update the landscapes you worked in (rewrite open threads in place) and add a sketchbook note with essence_note while you still hold the picture. Then answer the message. This note comes from Essence, not from the person.{% endif %}
{% if rest %}[Only the start of {{rest}} is above. Before you work in this area, read the rest with essence_read.]{% endif %}
{% if before %}[Essence] Stopped once, before it ran, to show your own rules for this moment. Check the call against them, then send it again: the same call goes through.

{{before}}{% endif %}
{% if ask %}[Essence learning] The person said something that may be a standing rule or may have been only for that moment. Nothing was changed. Ask the person which it is, then save a standing rule with essence_propose as a card.
{% for lesson in ask %}
- {{lesson.documentId}}: “{{lesson.text}}”
{% endfor %}{% endif %}
{% if unsaved %}[Essence learning] The person asked you to remember this, and it was not saved. Tell them.
{% for item in unsaved %}
- “{{item.text}}” {% if item.refused %}Essence refused this text. It is too long, starts like a card field or looks planted.{% else %}No landscape matches it. Ask the person where it belongs, then save it there with essence_propose as a card.{% endif %}

{% endfor %}{% endif %}
