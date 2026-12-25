<conversation>
{% for text in earlier %}
The person: {{text}}
{% endfor %}
The assistant: {{reply}}{% if questions %} {{questions}}{% endif %}

</conversation>

<message>
{{message}}
</message>

Which page?
