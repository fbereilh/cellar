# Cellar

[![CI](https://github.com/fbereilh/cellar/actions/workflows/ci.yml/badge.svg)](https://github.com/fbereilh/cellar/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/fbereilh/cellar)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/fbereilh/cellar)](https://github.com/fbereilh/cellar/releases)

**A Python notebook built for you and your AI agent to share.**

Run `cellar` in a project folder and a notebook opens in your browser on a live Jupyter kernel. An AI agent such as Claude Code connects to the same notebook over MCP, the Model Context Protocol. The agent adds and runs cells, and you watch the results arrive in real time. When you edit a cell, the agent is told on its next step.

Cellar saves ordinary `.ipynb` files that open in plain Jupyter. It keeps them git-clean, so re-running a notebook with the same results produces no diff.

![Cellar running a live analysis notebook: a markdown heading, Python cells, and an interactive DataFrame grid, with an outline and live variable inspector in the sidebar](docs/images/hero.png)

## Install

With Homebrew, trust the formula once, then install it:

```sh
brew trust --formula fbereilh/cellar/cellar
brew install fbereilh/cellar/cellar            # latest release
brew install --HEAD fbereilh/cellar/cellar     # or: track main
```

Cellar needs [`uv`](https://docs.astral.sh/uv/) on your `PATH`. Homebrew installs it, and Node, for you. Python 3.9 or later runs the kernel.

To update or check your version:

```sh
cellar --update
cellar --version
```

To install from a git clone, run `make setup`. [docs/SETUP.md](docs/SETUP.md) covers that path, how Cellar picks the project venv, and every environment variable.

## Quick start

```sh
cd your-project
cellar
```

Your browser opens on the folder. Click **New notebook**, or open an `.ipynb` from the sidebar. To bring in an agent, start Claude Code in the same folder. It connects through the `.mcp.json` file that Cellar writes there.

Press `Ctrl-C` to stop. Run `cellar ../other-repo` to open another folder.

## Working with agents

Cellar runs an MCP server that shares the live notebook and kernel with your browser. Claude Code finds it through `.mcp.json`. For Codex, which reads `.codex/config.toml` instead, run:

```sh
cellar harness add codex      # or: claude, or all
cellar harness list           # what Cellar manages here
cellar harness remove codex   # --strip also removes its entry
```

Cellar checks these configs on every start and repairs a missing entry. It merges into your config and leaves your other MCP servers alone. For another MCP client, register the stdio command `cellar mcp`.

The agent can read the notebook and the live kernel state, add, edit and run cells, and see the plots it draws. A kernel restart or a Cellar restart does not drop its session. A cell you hide from the agent stays out of everything it reads.

## Features

- **Cell types:** code, Markdown, SQL, raw, and chat cells that ask Claude about the notebook. Chat cells need the [`claude`](https://claude.com/claude-code) CLI.
- **Languages:** a notebook is Python, Mojo or Rust, chosen from the notebook toolbar. Mojo needs `uv pip install max` in the project venv. Rust runs on the [Evcxr](https://github.com/evcxr/evcxr) kernel, installed with `cargo install --locked evcxr_jupyter`.
- **Rich outputs:** matplotlib, Plotly, HTML, images and widgets render inline. pandas and polars DataFrames become a sortable, filterable grid.
- **Staleness tracking:** Cellar marks the cells whose inputs changed since they last ran.
- **Kernel help:** `Tab` completion and `Shift-Tab` docs come from the live kernel. `name?` works as in IPython. `input()` and a pdb debugger panel work in a cell.
- **Formatting:** black or ruff formats a Python cell, on demand or on every run.
- **Export to a module:** mark cells to write a `.py`, `.mojo` or `.rs` file, nbdev-style. Cellar reads nbdev's `#| export` directives too.
- **One kernel per notebook:** notebooks run in parallel, and a notebook can run against another git worktree as its code root.
- **Workspace tools:** file tabs that follow changes on disk, git blame and diff gutters, find in notebook, a command palette, and Jupyter-style keyboard shortcuts.
- **Checkpoints:** snapshot before a risky agent change and roll back.

<p align="center">
  <img src="docs/images/dataframe-grid.png" width="49%" alt="A pandas DataFrame rendered as Cellar's interactive grid, sorted by a column, with dtype headers, a filter box, and pagination">
  <img src="docs/images/revenue-plot.png" width="49%" alt="A matplotlib line chart rendered inline in a Cellar notebook, showing quarterly revenue by region">
</p>

Design notes on each feature are in [docs/dev-notes](docs/dev-notes/).

## Databricks

Open the sidebar's **Databricks** section, pick a profile and a cluster, and click **Connect**. Cellar binds `spark` and a `WorkspaceClient` as `w` into the kernel. You get a Unity Catalog browser, SQL cells that run on that session, and an upload of the open notebook to your workspace folder. Auth uses the profiles in `~/.databrickscfg`.

Agents can query the connection and restore a dropped session. They never start compute or sign you in. See [Databricks in SETUP.md](docs/SETUP.md#databricks).

## Run with Docker

The Docker image needs nothing else on the host. It ships a pinned kernel environment, so every run is identical. Run it from the project folder:

```sh
docker run --rm --init -v "$PWD":/workspace -p 8888:8888 -p 39587:39587 ghcr.io/fbereilh/cellar:latest
```

Open http://localhost:8888. Your folder is mounted at `/workspace`. Agents connect over HTTP at http://localhost:39587/mcp.

To build it yourself, run `docker build -t cellar .` in a clone, or `docker compose up --build`. To change the kernel packages, edit [`docker/kernel-requirements.txt`](docker/kernel-requirements.txt) and rebuild, or mount a requirements file and set `CELLAR_REQUIREMENTS` to its path.

Before you use it, know these limits:

- **Single user only.** Cellar has no login. Do not expose the ports beyond `localhost`.
- **No chat cells.** The image ships no `claude` CLI.
- **Databricks** needs `~/.databrickscfg` mounted read-only: `-v "$HOME/.databrickscfg":/home/cellar/.databrickscfg:ro`. A PAT profile works best, because OAuth's browser sign-in is awkward in a container.
- **On Linux**, files are written as uid 1000. Add `--user "$(id -u):$(id -g)"` if your user differs.
- The kernel uses the image's environment, not a host `.venv`. Set `-e CELLAR_VENV=/workspace/.venv` to use your own.

## Uninstall

```sh
brew uninstall cellar
brew autoremove
```

`brew autoremove` removes only dependencies that nothing else needs. To also remove Cellar's cached environment, settings and chat sign-ins, run `rm -rf ~/.cellar` and `brew untap fbereilh/cellar`. Your projects, their `.venv` folders and your terminal's `claude` login stay untouched. For Docker, run `docker rmi` on the image.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for dev setup, tests and conventions, and read the [Code of Conduct](CODE_OF_CONDUCT.md). Report security issues privately through [SECURITY.md](SECURITY.md). Each release's changes are in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE). Notices for ported editor syntax palettes are in [THIRD-PARTY.md](THIRD-PARTY.md).
