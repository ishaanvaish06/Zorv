# Two peer sync checklist

Zorv is a local first peer to peer notes application with no server and no accounts. Use two devices or two browser profiles when testing sync changes.

## Basic sync pass

1. Create a note on the first peer and wait for it to appear on the second peer.
2. Edit the same note on the second peer and confirm the first peer updates.
3. Rename, pin, or organise the note where the app supports it, then check both peers agree.
4. Delete a test note and confirm the deletion reaches the other peer.
5. Restart both peers and confirm the notes are still present from local storage.

## Offline pass

Take one peer offline, make an edit, then reconnect it. Confirm the edit syncs once, the note is not duplicated, and the other peer does not lose its own offline edit. Repeat with edits to the same note on both peers while offline.

## Reporting sync bugs

Include the browser or platform for each peer, whether they were on the same network, the order of edits, and which peer ended with the wrong content. Do not paste private note content into a public issue.
