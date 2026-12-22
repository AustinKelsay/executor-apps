# executor-apps

Standalone [Executor](https://executor.sh/docs) TypeScript apps with full pagination, decoding, and structured read-only inventory queries—designed to work directly with Executor and pair cleanly with [Everyindex](https://github.com/AustinKelsay/everyindex) (`eidx`).

Keeping these apps in their own repository keeps **Executor** (account authentication, API connectors, and approval-gated actions) cleanly separated from **Everyindex** (strictly read-only local indexing and search).

## Apps

| Directory | App | Auth | Read-only queries | Actions (approval-gated) |
| --- | --- | --- | --- | --- |
| [`drive/`](drive/) | `drive-readonly` | Google OAuth (`drive.readonly`) | `search`, `read`, `inventory`, `document` | None (strictly read-only) |
| [`gmail/`](gmail/) | `gmail-indexed` | Google OAuth (Gmail) | Stock read tools + `inventory`, `messageIds`, `message` | Stock Gmail tools (`send`, `draft`, `reply`, labels) |
| [`linear/`](linear/) | `linear` | Linear Personal API Key | `issues`, `teams` | `createIssue`, `addComment` |
| [`plaid/`](plaid/) | `plaid-readonly` | Plaid `clientId`, `secret`, `accessToken` | `accounts`, `transactions` | None (strictly read-only) |

## Quick start

### Linear and Plaid (standalone apps)

```bash
executor apps create --name linear --files linear
executor apps deploy --app "$LINEAR_APP_ID" --files linear --message "Deploy Linear app"

executor apps create --name plaid-readonly --files plaid
executor apps deploy --app "$PLAID_APP_ID" --files plaid --message "Deploy read-only Plaid app"
```

### Google Drive and Gmail (overlays on community apps)

`drive/` and `gmail/` layer paginated inventory queries onto reviewed copies of the community Google Drive and Gmail Executor apps—see [Everyindex's Executor guide](https://github.com/AustinKelsay/everyindex/blob/main/docs/executor.md) for the exact one-time copy-and-deploy commands.

## Tests

All 20 synthetic unit tests run offline with zero credentials or network access:

```bash
node --test drive/inventory.test.mjs gmail/inventory.test.mjs linear/inventory.test.mjs plaid/inventory.test.mjs
```
