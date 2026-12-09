# Filemax CLI

Send and receive files with [Filemax](https://filemax.dev) from the terminal: transfers, files received through Drops, Drops and your personal Drop link.

## Install

With Homebrew:

```sh
brew tap filippofortino/filemax-cli https://github.com/filippofortino/filemax-cli
brew install filemax
```

`brew upgrade filemax` picks up new releases.

With npm, on Node.js 22.18 or newer:

```sh
npm install -g @filemax/cli
```

Or download the `.tgz` from the latest [release](https://github.com/filippofortino/filemax-cli/releases) and run `npm install -g` on it.

## Getting started

```sh
filemax login               # approve in your browser, for one or more organizations
filemax whoami
filemax send report.pdf photos/ --to anna@example.com
filemax transfer:list
filemax transfer:download   # pick a transfer, saves into the current folder
filemax received:list
filemax drop:create --title "Photos from the shoot"
cat .env | filemax secret:create --label "Staging .env"
```

`filemax org:switch` moves between the organizations you signed in to, and `filemax logout` revokes the token it forgets. Every command has `--help`, and asks for anything you leave out.

`send`, `drop:create` and `secret:create` take every setting as a flag (`--expires 14`, `--members`, `--password`, `--accept-days 30`, `--file-type images`, `--views 5`…). Type one of them bare (`filemax send`) or add `-i` to choose each one step by step instead: flags you pass become the suggested answers, as in `filemax send cut.mov -i --expires 14`.

`secret:create` encrypts the text on your machine, the same way the web app does: Filemax only gets the ciphertext, and the key travels in the link after `#`.

Over SSH, or anywhere the browser can't reach this machine, create a token in Filemax under **Settings › API tokens** and pipe it in: `echo $TOKEN | filemax login`.

An interrupted `send` keeps its draft: run the command it prints (`filemax send --resume <id> <same paths>`) to upload only what is missing.

## Scripts and CI

With `--json`, `-n`, in CI, or when stdin is not a terminal, commands print JSON and never prompt. Commands that delete something then need `--force`.

| Variable             | Use                                                                          |
| -------------------- | ---------------------------------------------------------------------------- |
| `FILEMAX_TOKEN`      | Use this token instead of the stored one. It is never written to disk.       |
| `FILEMAX_URL`        | The server, for `FILEMAX_TOKEN` and `login` (default `https://filemax.dev`). |
| `FILEMAX_CONFIG_DIR` | Where tokens are stored (default `~/.config/filemax`).                       |
| `BROWSER`            | The command `login` opens the sign-in page with, or `none`.                  |

## Development

```sh
npm install
npm run dev -- whoami            # run from source
npm test
npm run check                    # format check and types
npm run fmt
```

The API client in `src/api/schema.ts` is generated from Filemax's OpenAPI spec: `npm run api:fetch && npm run api:generate` (set `FILEMAX_URL` to use a local server). The `spec-drift` workflow checks it against filemax.dev every Monday.

To release, bump `version` in `package.json`, then push a matching tag (`v0.2.0`); the release workflow attaches the package, stages it on npm and points the Homebrew formula in `Formula/filemax.rb` at it. npm publishing uses [trusted publishing](https://docs.npmjs.com/trusted-publishers): the `@filemax/cli` package on npmjs.com must list this repo's `release.yml` as its trusted publisher, allowed to stage. A staged version goes live once you approve it with 2FA under **Staged Packages** on npmjs.com, or with `npm stage approve <stage-id>`.
