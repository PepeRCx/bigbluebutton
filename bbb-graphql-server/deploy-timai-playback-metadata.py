#!/usr/bin/env python3
"""Apply only the TIM-AI playback entries from the checked-in Hasura project."""

import argparse
import copy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.request import build_opener, HTTPRedirectHandler, ProxyHandler, Request

ENDPOINT = "http://127.0.0.1:8085"
SOURCE = "BigBlueButton"
VIEWS = ("v_timai_playback", "v_timai_translation_status")
PREFERENCE_ACTION = "userSetTimAIPlayback"
ACTIONS = ("userReportTimAIPlayback", PREFERENCE_ACTION)


def find_one(entries, key, value):
    matches = [entry for entry in entries if entry.get(key) == value]
    if len(matches) != 1:
        raise ValueError(f"Expected exactly one {key}={value!r}")
    return matches[0]


def ensure_entry(entries, candidate, key):
    matches = [entry for entry in entries if entry.get(key) == candidate[key]]
    if len(matches) > 1:
        raise ValueError(f"Duplicate metadata identity {candidate[key]!r}")
    if matches:
        return matches[0]
    entry = copy.deepcopy(candidate)
    entries.append(entry)
    return entry


def merge_metadata(installed, candidate):
    if installed["version"] != 3 or candidate["version"] != 3:
        raise ValueError("Expected Hasura metadata format version 3")
    merged = copy.deepcopy(installed)
    live_source = find_one(merged["sources"], "name", SOURCE)
    repo_source = find_one(candidate["sources"], "name", SOURCE)
    if live_source["kind"] != "postgres" or repo_source["kind"] != "postgres":
        raise ValueError(f"Expected a PostgreSQL source called {SOURCE}")
    for view in VIEWS:
        identity = {"schema": "public", "name": view}
        entry = find_one(repo_source["tables"], "table", identity)
        ensure_entry(live_source.setdefault("tables", []), entry, "table")
    for action in ACTIONS:
        entry = find_one(candidate["actions"], "name", action)
        live_action = ensure_entry(merged.setdefault("actions", []), entry, "name")
        if action == PREFERENCE_ACTION:
            # Keep installed handlers, permissions and other argument definitions.
            channel = find_one(entry["definition"]["arguments"], "name", "channel")
            if channel.get("type") != "String":
                raise ValueError("Expected the repository TIM-AI channel argument to be nullable String")
            arguments = live_action["definition"].setdefault("arguments", [])
            if ensure_entry(arguments, channel, "name").get("type") != "String":
                raise ValueError("Installed TIM-AI channel argument is not nullable String")
    return merged


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def metadata_request(secret, operation, **options):
    request = Request(
        f"{ENDPOINT}/v1/metadata",
        data=json.dumps({"type": operation, **options}).encode(),
        headers={"Content-Type": "application/json", "X-Hasura-Admin-Secret": secret},
    )
    # Don't send the admin secret via a proxy or redirect.
    opener = build_opener(ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=30) as response:
            return json.load(response)
    except HTTPError as exc:
        # Avoid logging response bodies, which can contain sensitive metadata.
        raise ValueError(f"Hasura {operation} returned HTTP {exc.code}") from None
    except (URLError, TimeoutError):
        raise ValueError(f"Hasura {operation} did not complete; check Hasura before retrying") from None


def deploy(secret, candidate, backup_dir):
    exported = metadata_request(secret, "export_metadata", version=2, args={})
    installed = exported["metadata"]
    resource_version = exported["resource_version"]
    if type(resource_version) is not int or resource_version < 1:
        raise ValueError("Missing valid Hasura metadata resource version")
    merged = merge_metadata(installed, candidate)
    if installed == merged:
        result = metadata_request(secret, "get_inconsistent_metadata", args={})
        message = "TIM-AI playback metadata already present; no write needed."
    else:
        # mkstemp makes a new, owner-only file, without clobbering earlier backups.
        fd, backup = tempfile.mkstemp(prefix="hasura-before-timai-", suffix=".json", dir=backup_dir)
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(installed, output, indent=2)
            output.write("\n")
        print(f"Previous Hasura metadata saved to {backup}", flush=True)
        result = metadata_request(
            secret, "replace_metadata", version=2, resource_version=resource_version,
            args={"allow_inconsistent_metadata": False, "metadata": merged},
        )
        message = "TIM-AI playback metadata applied."
    if result.get("is_consistent") is not True:
        raise ValueError("Hasura did not confirm consistent metadata; inspect before retrying")
    print(message)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("backup_dir", type=Path, help="existing private directory for Hasura metadata backups")
    args = parser.parse_args()
    secret = os.environ.get("HASURA_GRAPHQL_ADMIN_SECRET")
    if not secret:
        parser.error("set HASURA_GRAPHQL_ADMIN_SECRET in the environment")
    if not args.backup_dir.is_dir():
        parser.error("backup_dir must be an existing directory")
    try:
        # Let the CLI resolve YAML includes and GraphQL action types; dry-run never applies the repo wholesale.
        rendered = subprocess.run(
            ["hasura", "metadata", "apply", "--dry-run", "--output", "json",
             "--endpoint", ENDPOINT, "--skip-update-check"],
            cwd=Path(__file__).resolve().parent, stdout=subprocess.PIPE, check=True, timeout=60,
        )
        candidate = json.loads(rendered.stdout)
        deploy(secret, candidate.get("metadata", candidate), args.backup_dir)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"TIM-AI metadata upgrade failed: {exc}\n")


if __name__ == "__main__":
    main()
