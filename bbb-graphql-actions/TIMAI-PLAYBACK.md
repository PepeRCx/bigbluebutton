# TIM-AI playback indicators

The indicators share state through BigBlueButton. `ai-voice-api` needs no update. Each accepted source utterance snapshots the meeting's target listeners from `v_user`. Once a translation is ready, each listener's dot stays red until the browser reports that the translated caption has disappeared and, if translated audio is enabled, that audio has ended. Only enabled channels are tracked: a captions-only listener waits for the caption to disappear; an audio-only listener waits for audio to end. The browser reports these events; the server does not independently verify them.

The client sets the caption preference with `userSetTimAIPlayback(channel: "captions", ...)`; omitting `channel` still sets the audio preference. It reports caption disappearance with `userReportTimAIPlayback(outcome: "caption-hidden", ...)` for that utterance.

## Rollout on an existing installation

**Do not run `bbb-graphql-server/deploy.sh`: it drops both `bbb_graphql` and `hasura_app`. Do not redeploy `ai-voice-api`.** Start from a matched checkout containing the schema, metadata, Actions, and HTML5 client. If TIM-AI playback is already installed and the Actions login is configured, repeat steps 2 and 3, then run `bash bbb-graphql-actions/deploy.sh` followed by `bash bigbluebutton-html5/deploy.sh`. Apply both server-side steps before deploying the new client. The SQL and metadata steps do not recreate databases or restart services. Test in staging, take your usual backups, and schedule the upgrade for low traffic: adding columns and replacing the status view take locks, and first-time installation also creates foreign keys on existing tables.

1. **Provision the dedicated PostgreSQL login once.** On a standard local installation, run the following on the database host and enter a strong password at the prompt. If `bbb_timai_actions` already exists, verify it is dedicated to this service, has no role memberships or elevated privileges, and reuse it. Do not use `bbb_core` or `bbb_hasura` for the actions service.

   ```sh
   sudo -u postgres -- createuser --login --no-superuser --no-createdb --no-createrole --pwprompt bbb_timai_actions
   ```

2. **Apply PostgreSQL DDL and grants.** From the checkout root (which must be readable by the database administrator account):

   ```sh
   sudo -u postgres -- bash bbb-graphql-server/deploy-timai-playback-db.sh
   ```

   For a non-default installation, run as the local operator with a database administrator connection via libpq settings (`PGHOST`, `PGPORT`, `PGUSER`, and a protected `PGPASSFILE` as needed). The database name is fixed to `bbb_graphql`; verify the target cluster matches Hasura's `BigBlueButton` source. The feature DDL and grants run in one transaction with a bounded lock wait. The script creates the feature objects on first install. On upgrade it adds nullable caption preference columns and a `captionPending` flag (false for existing work), and replaces the status view in place with the same columns. It preserves existing rows and grants and leaves the audio playback view unchanged: a caption-only wait cannot enqueue audio. It rejects incomplete or incompatible sets. If you customized the TIM-AI SQL, compare it to the `TimAI playback and translation work` block in `bbb_schema.sql` before continuing; the upgrade replaces the status projection.

   The actions login receives only feature grants: `CONNECT` on `bbb_graphql`, `USAGE` on `public`, `SELECT` on `v_user`, and `SELECT`, `INSERT`, `UPDATE`, `DELETE` on the two TIM-AI tables. No role memberships or default privileges are changed. The login still inherits any privileges granted to `PUBLIC`; review those against your site's database policy. Hasura's existing `bbb_hasura` role receives `SELECT` on the two TIM-AI views; the script does not grant it writes. If the installation uses a custom Hasura database role, have the database administrator grant that role `SELECT` on the two views before applying metadata.

3. **Apply Hasura metadata after the SQL step succeeds.** Run on the Hasura host with Python 3, the Hasura CLI on `PATH`, and Hasura reachable on the standard local endpoint (`127.0.0.1:8085`). Supply the deployed admin secret from your secret store. For example, from Bash in the checkout root:

   ```bash
   (umask 077; mkdir -p "$HOME/bbb-metadata-backups")
   (
     read -rsp 'Hasura admin secret: ' HASURA_GRAPHQL_ADMIN_SECRET
     printf '\n'
     export HASURA_GRAPHQL_ADMIN_SECRET
     python3 bbb-graphql-server/deploy-timai-playback-metadata.py "$HOME/bbb-metadata-backups"
   )
   ```

   This adds any missing TIM-AI view and action entries and adds the optional `channel` argument to the existing `userSetTimAIPlayback` action. It preserves installed handlers, permissions, and unrelated metadata, saves an owner-only backup before any write, and submits the update with the exported resource version to avoid clobbering another operator's changes. Inconsistent metadata is not allowed. Do not apply the full repository metadata to retry a failed update. SQL and metadata are separate: if metadata fails, leave the SQL in place, check the Hasura error/logs and source, and retry the metadata step after resolving the issue. After a timeout, check Hasura first; the request may have finished. Both steps can be rerun when needed. Keep the backup private. If reverting metadata, undo only the changes made by this script against the current metadata so later changes are not lost.

4. **Configure the Actions service to use the dedicated database login.** Without this step, Actions falls back to the read-only `bbb_hasura` login and cannot write the rows that turn the dots red. The Hasura admin secret from step 3 is not the database password.

   ```sh
   sudo sh -c 'umask 077; touch /etc/default/bbb-graphql-actions-timai; chmod 600 /etc/default/bbb-graphql-actions-timai'
   sudoedit /etc/default/bbb-graphql-actions-timai
   ```

   In that file, set `BBB_GRAPHQL_DB_USER=bbb_timai_actions` and `BBB_GRAPHQL_DB_PASSWORD` to the password from step 1, using systemd `EnvironmentFile` quoting if needed. If you no longer know the password, reset it interactively with `sudo -u postgres psql -X -d bbb_graphql -c '\password bbb_timai_actions'` and put the new password in the file. Set `BBB_GRAPHQL_DB_HOST`, `BBB_GRAPHQL_DB_PORT`, and `BBB_GRAPHQL_DB_NAME` only if the upgraded database is not at `127.0.0.1:5432/bbb_graphql`.

   Run `sudo systemctl edit bbb-graphql-actions` and add:

   ```ini
   [Service]
   EnvironmentFile=/etc/default/bbb-graphql-actions-timai
   ```

   Run `sudo systemctl daemon-reload`. From the checkout root, run `bash bbb-graphql-actions/deploy.sh` and then `bash bigbluebutton-html5/deploy.sh`. If both artifacts are already deployed and you only changed the service configuration, run `sudo systemctl restart bbb-graphql-actions` instead. Check the service's startup log for the database role (the bootstrap line does not log the password): `sudo journalctl -u bbb-graphql-actions -n 100 --no-pager | grep 'BBB GraphQL DB bootstrap'`. The latest line should show `user=bbb_timai_actions`.

   Use `tim-ai` for the meeting's audio captions provider and the actions translation provider. The TIM-AI API itself does not participate in playback acknowledgments, so do not run its `redeploy-systemd.sh` just for this change.

## Smoke test

In three browsers with Spanish, German, and English selected, speak Spanish. The Spanish dot should stay green, and the German and English dots should turn red. On the listener with captions and audio enabled, confirm the dot stays red until both the caption disappears and the audio ends, whichever happens last. On a captions-only listener, confirm it turns green when the caption disappears without waiting for audio. Neither listener's acknowledgment should settle the other listener's work.

Dots are per meeting participant, not per tab. Multiple tabs for one participant share preferences and acknowledgments. Turning off captions or audio releases only that channel's wait; it does not acknowledge the other channel. A failed translation does not wait for a caption. If a caption never appears or its disappearance is not reported, the wait expires and the work is marked failed. An audio error settles the audio side as failed but still waits for a pending caption. Failures are cleared after a short retention period, and preferences expire if the browser stops refreshing them.
