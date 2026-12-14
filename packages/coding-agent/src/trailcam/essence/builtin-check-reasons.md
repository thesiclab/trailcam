{% if signOff %}You signed off ({{hit}}) and the person did not say goodbye. The person ends the session. Say in one short line that the check caught you, and stay.{% endif %}
{% if lesserRoad %}You offered an interim or skipped path ({{hit}}) that the person did not ask for. Drop the shortcut and offer the complete path.{% endif %}
{% if dryRun %}You gave the person a separate dry-run command ({{hit}}). Put the preview inside the script: show the plan, ask y/N, and act only on yes.{% endif %}
{% if unsourced %}You recommended settings without a source ({{hit}}). Link to the source that verifies them, or label the recommendations unchecked.{% endif %}
