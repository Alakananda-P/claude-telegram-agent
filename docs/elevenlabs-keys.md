# ElevenLabs keys

- `ELEVENLABS_API_KEY` is the main key; `ELEVENLABS_API_KEYS` is a comma-separated list of backup keys.
- Since 2026-12-05 every transcription starts at the next key in turn (round robin), so one key's credits do not carry all the load.
- A key that is out of credits, rejected or rate limited (401/402/403/429) is skipped and the next key is tried in the same request.
- Change keys only through `render_env_change` (owner approval panel). Never print key values; refer to keys by their last 4 characters.
