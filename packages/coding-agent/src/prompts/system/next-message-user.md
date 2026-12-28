<conversation>
{% for turn in turns %}
The {{turn.who}}: {{turn.text}}
{% endfor %}
</conversation>

What does the person type next?
