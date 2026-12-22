/**
 * Cellar - the claude CLI chat engine (the one ChatEngine implementation).
 *
 * ## The frozen flag set is the safety boundary - treat it like the sandbox
 * ## attribute in HtmlPreview: one word wide, pinned by a unit test.
 *
 * `chatCliArgs()` disables every capability except "answer this text" plus, on
 * explicit user opt-ins, web search and workspace-confined file READS and
 * NOTHING wider: `--tools <names>` (`""` by default - no tools; `WebSearch`
 * when the run opted in - search is mediated, so it is deliberately NOT
 * WebFetch or any fetch-shaped tool; `Read,Glob,Grep` when reads are on -
 * read-only, so never `Write`/`Edit`/`Bash`), `--allowedTools <rules>` on the
 * capability shapes ONLY (see below - `--tools` alone makes the tool exist but
 * leaves the CALL permission-gated, so an opt-in would be inert; the default
 * shape passes neither flag and is byte-for-byte the pre-settings argv),
 * `--disallowedTools <rules>` on the reads shape ONLY (the current notebook,
 * Cellar's `.cellar/` state, and by default every other notebook - see the
 * denial section below),
 * `--disable-slash-commands`, `--setting-sources ""` (the user's/project's
 * CLAUDE.md, settings.json hooks, allowedTools etc. are never loaded),
 * `--strict-mcp-config` with no MCP config (no MCP servers),
 * `--no-session-persistence` (nothing written into the slot's history). The CLI
 * is spawned with the scrubbed env (`chatChildEnv`) and a NEUTRAL cwd
 * (`os.tmpdir()`), so no project directory can contribute context. The model is
 * a user setting, but NO user text reaches argv: the stored value is constrained
 * to `$lib/chatCell`'s closed `CHAT_MODELS` list (`normalizeChatModel`, applied
 * HERE as well as at the settings read, so no caller can route around it) and
 * anything else falls back to the default. And the permissions-bypass flag (the
 * "dangerously skip" one) is never passed - a read-only search tool needs no
 * permission skipped, and the literal appearing ANYWHERE in this module (this
 * comment included) is a test failure.
 *
 * ## `--tools` REQUESTS a tool; `--allowedTools` GRANTS the call
 *
 * Measured against claude 2.1.237: with `--tools WebSearch` alone the session
 * LISTS the tool (so `system/init` reports it and the allowlist assertion below
 * passes), but in non-interactive `-p` mode the CALL is still permission-gated
 * - the model calls WebSearch and the CLI answers `Claude requested permissions
 * to use WebSearch, but you haven't granted it yet.`, so the opt-in is INERT
 * and the reply a user sees is a dead end Cellar offers no way out of (and not
 * the `unsafe_init` path any copy explains). The identical argv plus
 * `--allowedTools WebSearch` performs the search and returns cited results, so
 * the search shape passes BOTH flags - and both from the SAME
 * `chatToolPolicy(caps)` the init assertion reads. That ONE policy decides the
 * request, the grant, the DENIAL, the init assertion, the frozen prompt and the
 * child's cwd, so the grant can never name a tool the run did not request and
 * then assert, nor outrun the denials taken back from inside it. ONE per run,
 * literally: `runOnce` derives it and THREADS it into `chatCliArgs`, because the
 * policy reads the filesystem and a second derivation is a second reading. An EMPTY
 * `--allowedTools` is never passed: the
 * default shape omits the flag entirely, which is what keeps its argv
 * byte-for-byte the pre-settings one.
 *
 * ## Workspace reads are CONFINED BY PATH-SCOPED GRANTS, and nothing else
 *
 * A chat cell's prompt is partly notebook CONTENT, and web search is an outbound
 * channel, so unconfined reads would put `.env` files, credentials and keys one
 * prompt away from an exfiltration path. Confinement is therefore the feature,
 * not a nicety attached to it - and it is enforced by the GRANT PATTERN, which
 * is the one mechanism measured to work. Probed against claude 2.1.238
 * (2026-08-21), every case driven end to end through a real `-p` run:
 *
 *   - A BARE `--allowedTools Read,Glob,Grep` grant is NOT confined by anything,
 *     the child's cwd included: from a cwd inside the workspace, an absolute
 *     path to a file outside it was READ, and an unscoped `Grep` returned the
 *     matching LINE CONTENT of a file outside it. So the cwd is never the
 *     confinement mechanism, and a grant must never be spelled bare.
 *   - A PATH-SCOPED grant (`Read(//abs/root/**)`, likewise `Glob`/`Grep`)
 *     refuses everything outside the root: the CLI answers the call with
 *     `is_error: true` and "requested permissions to read from <path>, but you
 *     haven't granted it yet", i.e. an ungranted call is DENIED in `-p` mode
 *     rather than prompting. Every read tool must carry its own pattern -
 *     scoping `Read` while leaving `Grep` bare leaks file content through Grep.
 *   - Inside the root everything still works: nested directories, dotfiles, the
 *     root path itself as an explicit `path` argument, and the tools' default
 *     (no `path`) behaviour, which is why reads-on moves the cwd there.
 *   - The escapes are closed by the CLI's own matcher, not by us: an absolute
 *     path containing `..` that resolves outside is refused, and the refusal
 *     names the RESOLVED path, which is what shows matching happens after
 *     normalization rather than lexically; and an absolute path through an
 *     in-workspace symlink whose target is outside is refused too, even though
 *     it is LEXICALLY inside the pattern (that refusal names the path as
 *     given, so the link is resolved for the decision and not for the message).
 *     Both pinned against the real binary in `chat-workspace-reads.spec.ts`.
 *   - A workspace path containing a space, a comma, and even the adversarial
 *     segment `,Read,` - which would inject a BARE unscoped `Read` grant if the
 *     flag's "comma or space-separated" parsing split the value - kept working
 *     inside and kept refusing outside. The value is not split within one argv
 *     element.
 *   - CHARACTERS MEANINGFUL TO THE RULE GRAMMAR WERE DRIVEN ONE BY ONE, and the
 *     results land in FOUR different places - so the doc names the members,
 *     never a class: `* ? [ ] { }` WIDEN the grant (`<root>/ws[ab]` yielded a
 *     rule the matcher glob-INTERPRETED, reading `<root>/wsa/secret.txt` in a
 *     SIBLING directory); `\` BREAKS child startup (with `<root>/ws\a` really
 *     on disk the CLI refused to launch, rc=1, "Can't access working
 *     directory"); `(` and `)` are SAFE in BOTH the spaced and the ADJACENT form
 *     (`<root>/ws (2)` and `<root>/report(2)` each read inside and still refused
 *     outside), so ordinary names like `~/Projects/analysis (2)` keep working;
 *     and the extglob-shaped `@(`, `+(`, `!(` were each driven against a
 *     workspace with the sibling an extglob would have covered and were INERT
 *     (sibling refused, inside read fine). `chatReadRoot` refuses the first two
 *     groups because they were measured to FAIL, and the extglob prefixes as a
 *     DURABLE PRECAUTION - extglob being off is an unstated detail of the CLI's
 *     matcher a future version could flip - never because they were measured to
 *     leak. Refused rather than escaped, escape semantics being unmeasured.
 *   - The child WRITES NOTHING into that cwd: with the shipped flags
 *     (`--no-session-persistence`, `--setting-sources ""`) a successful
 *     reads-on run left the workspace directory tree byte-identical, so moving
 *     the cwd there does not dirty the user's checkout. Pinned by the same spec,
 *     because it is a property of the CLI a future version could change.
 *
 * The root is the WORKSPACE, deliberately not a notebook's code root: a code
 * root may be an external git worktree, and Cellar's standing rule is that such
 * a root grants a kernel cwd and not one byte of file reach (every file surface
 * stays workspace-scoped, through `resolveInWorkspace`). Reads follow that rule
 * rather than inventing a second answer.
 *
 * ## The grant says WHERE; the denial says what stays unreadable there
 *
 * A grant over the workspace would otherwise hand back, through the file
 * system, exactly what the transcript deliberately withholds: the notebook file
 * carries every cell the user marked `hidden_from_agent`, and so do the copies
 * Cellar itself writes beside it (`<stem>.py`, `<stem>.html`,
 * `.ipynb_checkpoints/<stem>-checkpoint.ipynb`) and `<root>/.cellar/`'s
 * checkpoint store. So a reads-on run also passes `--disallowedTools`, built by
 * the SAME `chatToolPolicy` and enumerated in `denialPatterns`: the CURRENT
 * notebook and the artifacts named after it (always, whatever its extension),
 * `<root>/.cellar/` whole, and - unless the person opted other notebooks in -
 * every `.ipynb` FILE in the workspace. Measured against claude 2.1.238: a deny
 * rule BEATS the allow rule for a path inside the granted root, a sibling file
 * in that root still reads, and the denial is enforced per file by the tools
 * themselves (a Grep over the granted directory for the denied file's content
 * found nothing, and a recursive Glob for every `.ipynb` under it listed
 * nothing), which is what makes it bound Grep and Glob and not only Read.
 *
 * Denying the current notebook is an ANSWER-QUALITY decision as much as a
 * privacy one - the model already holds it as a curated, FRESH transcript, so
 * reading the file could only add a stale copy, the hidden cells, and a second
 * conflicting view of the thing it is looking at. The rationale, the by-NAME
 * (never by file type) shape of the derived-artifact rules, and the two
 * residuals this layer does NOT cover all sit in full at `denialPatterns`.
 *
 * Fail-closed all the way down: `chatToolPolicy` refuses any root it cannot
 * confine (non-string, empty, relative, non-POSIX, or carrying one of
 * `UNCONFINABLE_ROOT_CHARS`/`EXTGLOB_PREFIX`) and yields a READ-LESS policy, so
 * the failure mode of every unknown is today's tool-less session - and it
 * requires a deniable notebook path by the same rule, so there is no way to
 * reach a granted read whose notebook denial was skipped.
 * And because the frozen system prompt is chosen from that same policy, a run
 * that ends up read-less is also told it cannot read.
 *
 * The one thing reads-on adds that a policy cannot decide is a cwd that may
 * VANISH: `run-chat.ts` checks the workspace exists, but a delete landing between
 * that check and the spawn raises the SAME `ENOENT` a missing `claude` binary
 * does - and node reports the two IDENTICALLY (measured on node 22: `path` and
 * `syscall` name the COMMAND either way), so `spawnFailure` discriminates on the
 * cwd itself rather than on the error's fields.
 *
 * ## The init assertion (fail closed, EXACT allowlist - never a relaxation)
 *
 * Flags are a REQUEST; the CLI's own `system/init` event is the REPORT of what
 * the session actually got. Every run asserts that report against the tool set
 * THAT RUN requested, exactly: `tools` must equal the requested SET (`[]` for a
 * default run - byte-for-byte today's guarantee; `['WebSearch']` for a
 * search-on run; the read tools for a reads-on run - a report carrying any tool
 * the run did not request, or missing one it did, is the same verdict). It is a
 * SET comparison because the CLI reports its own order (a `Read,Glob,Grep`
 * request comes back `["Glob","Grep","Read"]`), and it compares bare NAMES
 * because that is what `system/init` reports - the path scope lives in the
 * grant, which is why the two are derived together. `mcp_servers` and
 * `slash_commands` stay asserted empty on EVERY path (`skills` empty when
 * present). A violation KILLS the child and fails the run `unsafe_init` rather
 * than rendering a reply produced by a session whose capabilities do not match
 * the request. A future CLI version that renames those fields fails closed
 * too: "cannot verify" is not "safe".
 *
 * The MISSING event fails closed the same way, and that is the same rule rather
 * than an extra one: an assertion that only runs when the report arrives is no
 * assertion at all, so a CLI that renames the event, drops it, or stops emitting
 * it under some future `stream-json` default would otherwise stream a reply from
 * a session whose capabilities were never verified. So NO delta is forwarded
 * before a verified init (the same guard the condemned-session case uses), and a
 * run that exits successfully having never reported one fails `unsafe_init`.
 *
 * ## Feed on stdin, close it
 *
 * The prompt is written to stdin and stdin is CLOSED. Passing it as the argv
 * positional was measured stalling ~3s waiting on stdin AND printing a warning
 * to stdout that corrupts the JSON stream - the design report's reproduction.
 *
 * ## stream-json shapes this parses (probed against claude 2.1.x, committed in
 * ## the unit fixtures)
 *
 *   {type:'system',subtype:'init',tools:[],mcp_servers:[],slash_commands:[],skills:[],claude_code_version,...}
 *   (with `--tools WebSearch`, claude 2.1.237 reports tools:["WebSearch"] - exactly
 *   the requested tool and nothing else; probed rather than assumed, and committed
 *   as the SEARCH_INIT fixture beside SAFE_INIT in the unit test)
 *   {type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'...'}}}
 *   {type:'assistant',message:{content:[{type:'tool_use',id,name,input},...]}}
 *   {type:'user',message:{content:[{type:'tool_result',tool_use_id,is_error?,content},...]}}
 *   (the tool-activity pair, probed against claude 2.1.241 and committed verbatim
 *   as tests/unit/fixtures/chat-cli-*.ndjson; `ChatToolTracker` pairs them and
 *   reads NOTHING off a result but its id and `is_error` - see tool-lines.ts)
 *   {type:'rate_limit_event',rate_limit_info:{status:'allowed'|...,resetsAt:<epoch-sec>,...}}
 *   {type:'result',subtype:'success',is_error:false,result:'...',...}
 *
 * Unknown event types and non-JSON lines are skipped - the stream is versioned
 * by the CLI, and a parser that threw on a new event type would break every
 * chat cell on a CLI update.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { normalizeChatModel } from '$lib/chatCell';
import { customInstructionsBlock } from '$lib/customInstructions';
import { chatChildEnv, CLAUDE_BIN } from './env';
import type { ChatEngine, ChatEngineFailure, ChatEngineResult, ChatEngineRunArgs } from './engine';
import { ChatToolTracker } from './tool-lines';
import { forgetChatRun, recordChatRun } from '../chat-run-registry.js';

/**
 * The one tool a search-on run requests, spelled exactly as the CLI reports it
 * in `system/init` (probed against claude 2.1.237: `--tools WebSearch` reports
 * `tools:["WebSearch"]`, nothing else). Search ONLY - never WebFetch: search is
 * mediated, arbitrary URL fetching is not.
 */
export const WEB_SEARCH_TOOL = 'WebSearch';

/**
 * The read tools a workspace-reads run requests, spelled exactly as the CLI
 * reports them in `system/init`. Probed against claude 2.1.238: `--tools
 * Read,Glob,Grep` reports `tools:["Glob","Grep","Read"]` - the same SET, in the
 * CLI's own order, which is why the init assertion compares sets and never
 * array order.
 *
 * READ-ONLY, and deliberately not one tool wider: no `Write`/`Edit` (a chat cell
 * is a place to learn about code, not a second editor beside the notebook), no
 * `Bash` (which is arbitrary execution and would make every path rule below
 * decorative), and never `WebFetch`.
 */
export const READ_TOOLS: readonly string[] = ['Read', 'Glob', 'Grep'];

/** The per-run capabilities a policy is derived from. */
export interface ChatCapabilities {
	/** Only a literal `true` widens the session to web search. */
	webSearch?: boolean;
	/**
	 * The ABSOLUTE directory workspace reads are confined to, or null/absent for
	 * no reads at all. `chatToolPolicy` re-validates it (see there): anything it
	 * cannot confine yields a read-less policy rather than an unconfined one.
	 */
	readRoot?: string | null;
	/**
	 * The ABSOLUTE path of the notebook this run is answering in - ALWAYS denied
	 * when reads are on (see `denialPatterns` rule 1), whatever its extension.
	 *
	 * Reads need BOTH this and `readRoot`: without a notebook to deny there is no
	 * way to keep the always-denied promise, so `chatToolPolicy` yields a
	 * read-less policy rather than an unbounded one. That is what makes the
	 * promise structural instead of a discipline every caller has to remember.
	 */
	notebookPath?: string | null;
	/**
	 * May OTHER notebooks in the workspace be read? Only a literal `true` opens
	 * them (the person-scoped opt-in); the CURRENT notebook stays denied either
	 * way, as does `<root>/.cellar/`.
	 */
	otherNotebooks?: boolean;
}

/**
 * One run's tool decision: the bare tool NAMES and the GRANT rules, from one
 * function so request, grant and assertion can never drift.
 *
 * The two lists are not the same strings and that is the whole point of keeping
 * them together. `--tools` and the `system/init` assertion speak bare NAMES
 * (`Read`); `--allowedTools` speaks permission RULES, and for the read tools
 * those rules carry a path pattern (`Read(//abs/path/**)`) - which is what makes
 * the reads confined rather than a licence to read the filesystem. Derived
 * side by side, a grant can never name a tool the run did not request and then
 * assert, and a scoped tool can never be granted unscoped by accident.
 */
export interface ChatToolPolicy {
	/** What `--tools` requests AND what `system/init` must report, exactly. */
	readonly tools: readonly string[];
	/** What `--allowedTools` grants (path-scoped for the read tools). */
	readonly grants: readonly string[];
	/**
	 * What `--disallowedTools` takes back INSIDE that grant - the current
	 * notebook, `<root>/.cellar/`, and (unless opted out of) every other
	 * `*.ipynb`. Empty whenever reads are off, so the default argv is unchanged.
	 */
	readonly denials: readonly string[];
	/** The confinement root reads were granted under, or null when reads are off. */
	readonly readRoot: string | null;
	/** Whether web search was granted (decides the frozen prompt with `readRoot`). */
	readonly webSearch: boolean;
}

/**
 * Characters a path may not contain if it is to become a LITERAL rule - each
 * DRIVEN against claude 2.1.238, and the results land in three different places,
 * which is why this set is exactly these seven characters rather than
 * "punctuation" or "glob-ish":
 *
 *   - `* ? [ ] { }` WIDEN THE GRANT, a real confinement escape. A workspace at
 *     `<root>/ws[ab]` produced `Read(//<root>/ws[ab]/**)`, which the matcher
 *     glob-INTERPRETED: it read its own file AND read `<root>/wsa/secret.txt`
 *     in a SIBLING directory, returning the secret.
 *   - `\` BREAKS CHILD STARTUP, which is worse than it looks. With a real
 *     directory `<root>/ws\a` on disk, the CLI refused to launch at all: rc=1,
 *     stderr `Can't access working directory <root>/ws\a: Path "<root>/ws\a"
 *     does not exist`. Passed through, that surfaces to the user as an opaque
 *     `api_error` on a run they asked to read files; refused, they get a
 *     coherent read-less run whose frozen prompt truthfully says it cannot read.
 *   - `(` and `)` are SAFE and deliberately NOT refused, driven in BOTH the
 *     spaced and the ADJACENT form (a different question each, since only the
 *     adjacent one could be an extglob): `<root>/ws (2)` and `<root>/report(2)`
 *     each produced a rule that read its own file and still REFUSED a path
 *     outside it. `~/Projects/analysis (2)` and `report(2)` are entirely
 *     ordinary directory names and must keep working, so a bare `@`, `+` or `!`
 *     anywhere in a path stays allowed too (`my@notes`, `c++`, `important!`).
 *
 * `EXTGLOB_PREFIX` is the one refusal here that is NOT a measured leak, and the
 * distinction matters: `@(`, `+(` and `!(` were each driven against a real
 * workspace with a sibling the extglob would have covered (`runs@(a|b)` beside
 * `runsa`, `data!(old)` beside `dataX`, `logs+(x)` beside `logsx`) and all three
 * were INERT - the sibling was refused and the inside read still worked, i.e.
 * extglob is off in this engine. They are refused anyway as a DURABLE
 * PRECAUTION: extglob being disabled is an unstated implementation detail of the
 * CLI's matcher that a future version could flip, and this module fails closed
 * on grammar it cannot depend on. Do not restate this as a measured leak - it
 * was measured NOT to leak.
 *
 * The refused characters are refused rather than escaped, on this module's
 * standing fail-closed doctrine: the matcher's escape semantics are UNMEASURED,
 * and a wrong escape reopens the hole while looking fixed. Such directory names
 * are rare, and the degradation stays coherent - a read-less run is also TOLD it
 * cannot read. Do not widen this set by analogy: every member is here because it
 * was driven, and every non-member because it was driven too.
 */
const UNCONFINABLE_ROOT_CHARS = /[*?[\]{}\\]/;

/** The extglob-shaped two-character prefix - see `UNCONFINABLE_ROOT_CHARS`. */
const EXTGLOB_PREFIX = /[@+!]\(/;

/**
 * An absolute path this module can express as a LITERAL permission rule,
 * normalized - or null when it cannot.
 *
 * ONE rule for both sides of the policy: the confinement ROOT a grant is scoped
 * to, and the paths a DENIAL names. They ask the same question (can this path be
 * spelled so the matcher treats every character of it literally) and answering it
 * twice is how the two would drift into disagreeing about which paths are safe.
 *
 * Fails CLOSED on everything it is not sure of, because the alternative to a
 * confined read is an unconfined one, and the alternative to a literal denial is
 * a denial that silently misses its target: a non-string, an empty string, a
 * relative path, anything that does not normalize to a POSIX-absolute path, and
 * anything carrying one of `UNCONFINABLE_ROOT_CHARS` or an `EXTGLOB_PREFIX` all
 * yield null (= reads off). The POSIX check is not incidental - the `//` rule
 * prefix below is the CLI's absolute-path spelling and was measured on POSIX
 * only, so a Windows-style path is refused rather than turned into a rule whose
 * matching behaviour nobody here has established.
 */
export function literalRulePath(value: unknown): string | null {
	if (typeof value !== 'string' || !value.startsWith('/')) return null;
	const abs = resolve(value);
	if (!abs.startsWith('/')) return null;
	if (UNCONFINABLE_ROOT_CHARS.test(abs) || EXTGLOB_PREFIX.test(abs)) return null;
	return abs;
}

/**
 * The confinement root, normalized, or null when this value cannot be confined.
 * The root half of `literalRulePath` - see there for what is refused and why.
 */
export function chatReadRoot(value: unknown): string | null {
	return literalRulePath(value);
}

/**
 * `//<path-without-leading-slash>` - the CLI's own spelling of an absolute path
 * inside a permission rule. Every path reaching here passed `literalRulePath`,
 * so every character of it is matched literally.
 */
function rulePath(abs: string): string {
	return `//${abs.replace(/^\/+/, '')}`;
}

/**
 * The `--allowedTools` path pattern confining a read tool to `root`.
 *
 * Measured against claude 2.1.238 (see the module header's confinement section):
 * the `/**` suffix admits the root itself, every nested file and dotfiles, and
 * refuses everything outside it.
 */
function readGrantPattern(root: string): string {
	return `${rulePath(root)}/**`;
}

/** Cellar's own per-project state directory, denied whole (see `denialPatterns`). */
const CELLAR_STATE_DIR = '.cellar';

/** Jupyter's own autosave copy directory, beside the notebook it copies. */
const JUPYTER_CHECKPOINT_DIR = '.ipynb_checkpoints';

/**
 * The current notebook's own path plus every artifact DERIVED FROM ITS NAME that
 * carries the same cells - or null when any of them cannot be expressed as a
 * literal rule.
 *
 * Denying the notebook file alone is not enough, because Cellar itself writes
 * copies of those cells beside it and NONE of those writers filters
 * `hidden_from_agent`: `jupytext-actions.ts`'s "Save as .py" renders every cell
 * into `<stem>.py`, `export-html.ts` renders every cell AND its outputs into
 * `<stem>.html` (that filter is deliberately MCP-only), `convertPyToIpynb`
 * writes `<stem>.ipynb`, and Jupyter's own autosave copies the whole document
 * into `.ipynb_checkpoints/<stem>-checkpoint.ipynb`. Each is the denied content
 * reachable through a back door.
 *
 * BY NAME, never by file TYPE, and that is the whole shape of this rule: `.py`
 * is exactly what a chat cell exists to read and what the Settings copy promises
 * stays readable, so denying those extensions wholesale would gut the feature to
 * close a leak that only ever involves the notebook's OWN name. Driven end to
 * end against claude 2.1.238: with these rules and no blanket notebook block,
 * the four named artifacts came back unreadable while a sibling `helper.py`, a
 * sibling `report.html` and another notebook all still read.
 *
 * The checkpoint copy is denied UNCONDITIONALLY rather than riding the
 * by-default notebook block - it IS the current notebook, so the
 * other-notebooks opt-in must not open it.
 *
 * Returns NULL rather than a partial list when any target is un-patternable, and
 * the caller turns that into a READ-LESS run: a deny pattern the matcher would
 * glob-interpret does not merely miss, it matches the WRONG file. Measured
 * against claude 2.1.238 with the notebook at `<ws>/data[1].ipynb` beside a decoy
 * `<ws>/data1.ipynb`: the rule denied the DECOY and left the real notebook
 * READABLE - "the current notebook is always denied" silently false. So reads
 * are granted only where the notebook can PROVABLY be denied; an un-patternable
 * name costs the reads, never the guarantee. (`literalRulePath` already refuses
 * such a notebook path outright, so this is the same rule applied to the derived
 * names as well, keeping the invariant structural if the derivation ever grows.)
 */
function deniableNotebookPaths(notebookPath: string): string[] | null {
	const dir = dirname(notebookPath);
	const stem = basename(notebookPath).replace(/\.(ipynb|py)$/i, '');
	const targets = [
		notebookPath,
		join(dir, `${stem}.py`),
		join(dir, `${stem}.ipynb`),
		join(dir, `${stem}.html`),
		join(dir, JUPYTER_CHECKPOINT_DIR, `${stem}-checkpoint.ipynb`)
	];
	const safe: string[] = [];
	for (const target of targets) {
		const literal = literalRulePath(target);
		if (literal === null) return null;
		if (!safe.includes(literal)) safe.push(literal);
	}
	return safe;
}

/**
 * The CANONICAL spelling of `abs` - symlinks resolved - or `abs` unchanged when
 * it cannot be resolved (it does not exist yet, or the walk is refused).
 *
 * ## Why the whole policy is built in the canonical namespace
 *
 * A path and its realpath are TWO SPELLINGS of one file, and the CLI's permission
 * layer does not treat them alike. Measured against claude 2.1.238 on a workspace
 * whose path traverses a symlink - on macOS `/var` and `/tmp` are symlinks into
 * `/private`, so this is every `mkdtemp` workspace and any workspace under
 * `/tmp`, not a corner case:
 *
 *   - policy built LEXICALLY, the model searching the lexical path: `Read` of the
 *     current notebook was DENIED, but `Grep` over the granted directory RETURNED
 *     ITS CONTENT - exactly the hidden-cell content rule 1 exists to withhold.
 *   - policy built CANONICALLY, the model searching the canonical path: bound.
 *     No leak, through any of the three tools.
 *   - policy built canonically, the model searching the LEXICAL path: leaks again.
 *
 * So the GRANT binds across both spellings while the DENY binds only when the
 * path the tool is handed sits in the same namespace as the rule - a fail-open
 * asymmetry, and one we cannot repair from outside the CLI. What we CAN do is
 * never be in the mismatched situation: canonicalising the root makes the child's
 * cwd canonical, so the tools' default path and every relative path the model
 * forms are canonical too, and the deny binds.
 */
function canonicalPath(abs: string): string {
	try {
		return realpathSync(abs);
	} catch {
		return abs;
	}
}

/** Which half of the reads precondition a workspace/notebook pair fails. */
export type ChatReadsBlockedCause = 'workspace' | 'notebook';

/**
 * WHY a path cannot be spelled as a literal rule - the two kinds are kept apart
 * in the VERDICT, not merely in the copy that renders it, because they have
 * different remedies and only one of them has a remedy at all:
 *
 *   - `character`: one path SEGMENT carries a refused character, so the segment
 *     is nameable and renaming that thing genuinely fixes it.
 *   - `platform`: the path is not POSIX-absolute at all. The `//` rule prefix
 *     was measured on POSIX only, so on Windows EVERY path fails this way, for a
 *     structural reason no rename can touch. A "rename the folder" remedy there
 *     can never work, and this module's own doctrine is that a remedy naming
 *     something the user cannot act on is worse than no remedy.
 */
export type ChatPathRefusal = { kind: 'platform' } | { kind: 'character'; segment: string };

/** Why `value` cannot be spelled as a literal rule, or null when it can. */
export function chatPathRefusal(value: unknown): ChatPathRefusal | null {
	if (typeof value !== 'string' || !value.startsWith('/')) return { kind: 'platform' };
	const abs = resolve(value);
	if (!abs.startsWith('/')) return { kind: 'platform' };
	// Name the FIRST offending segment rather than the whole path: the copy has to
	// point at one thing to rename, and an ancestor directory is as likely to be
	// the culprit as the leaf (a `<ws>/sub[x]/analysis.ipynb` notebook is refused
	// for the DIRECTORY's sake, so "rename this notebook" would be useless advice).
	for (const segment of abs.split('/')) {
		if (segment && (UNCONFINABLE_ROOT_CHARS.test(segment) || EXTGLOB_PREFIX.test(segment))) {
			return { kind: 'character', segment };
		}
	}
	return null;
}

/**
 * One path put through the WHOLE confinement question, in the one order that is
 * correct - or the refusal, naming the spelling that actually failed.
 *
 * validate -> canonicalise -> RE-validate, and both halves of the answer come
 * out of here so no caller repeats the sequence. That is not tidiness: the
 * engine (`chatToolPolicy`) and the Settings verdict (`chatReadsBlockedCause`)
 * must agree about every path, and they drifted the moment one of them
 * canonicalised and the other did not - a workspace whose LEXICAL path is clean
 * but whose realpath carries a refused character had the pane promising reads
 * while every run silently fell back to read-less, which is exactly the silent
 * capability gap the DETECT half exists to remove.
 *
 * The ORDER is load-bearing and there is a test pinning it: `realpathSync`
 * resolves a RELATIVE path against the process's own cwd, so canonicalising an
 * unvalidated value turns `'relative/dir'` - which must be REFUSED - into a real
 * absolute path and grants reads over whatever directory Cellar is running in.
 * Re-validating the canonical form matters just as much: that spelling is what
 * gets EMITTED into the rules, so it is the spelling the refused characters have
 * to be checked against.
 *
 * `refused` carries the normalized spelling whose segments were rejected, so a
 * caller reporting the failure names something the person can act on rather than
 * a segment of the other spelling.
 */
type ChatPathConfinement =
	| { ok: true; lexical: string; canonical: string }
	| { ok: false; refusal: ChatPathRefusal; refused: string | null };

function confineRulePath(value: unknown): ChatPathConfinement {
	const lexicalRefusal = chatPathRefusal(value);
	const lexical = literalRulePath(value);
	if (lexicalRefusal !== null || lexical === null) {
		return {
			ok: false,
			refusal: lexicalRefusal ?? { kind: 'platform' },
			refused: typeof value === 'string' && value.startsWith('/') ? resolve(value) : null
		};
	}
	const resolved = canonicalPath(lexical);
	const canonicalRefusal = chatPathRefusal(resolved);
	const canonical = literalRulePath(resolved);
	if (canonicalRefusal !== null || canonical === null) {
		return { ok: false, refusal: canonicalRefusal ?? { kind: 'platform' }, refused: resolved };
	}
	return { ok: true, lexical, canonical };
}

/** One reads-availability verdict: which half failed, why, and at which segment. */
export interface ChatReadsBlocked {
	cause: ChatReadsBlockedCause;
	kind: ChatPathRefusal['kind'];
	/** The offending path segment - present only for a `character` refusal. */
	segment?: string;
	/** True when the offending segment IS the notebook's own file name. */
	isNotebookName?: boolean;
}

/**
 * Why a reads-on run would silently come back READ-LESS, or null when reads can
 * really be granted - the DETECT half of the Settings pane's report.
 *
 * The fail-closed fallbacks above are deliberate, but on their own they are
 * SILENT: the toggle still renders on and the copy still promises the reply may
 * browse the workspace, while the only report goes to the MODEL through the
 * frozen prompt, so the person meets a reply that merely seems broken. This is
 * the same DETECT + REPORT shape the Databricks card already applies to a
 * silently-inert capability (`sdkDbutils`).
 *
 * It reports MORE than a cause, because a report can only name what the verdict
 * identified: the offending SEGMENT and the KIND of refusal ride along, so the
 * copy can point at the right thing to rename - or, for a `platform` refusal,
 * offer no rename at all. Guessing that the notebook's own file name is at fault
 * is wrong on a reachable path: an un-patternable ancestor DIRECTORY raises the
 * notebook cause too.
 *
 * The two CAUSES are reported separately because they differ in scope: a
 * `workspace` verdict means no notebook here can have reads, while a `notebook`
 * verdict is about THAT notebook - reads keep working in the one beside it. The
 * workspace is checked first, since an unusable root makes the rest moot.
 *
 * It answers by running each path through `confineRulePath` - the SAME helper,
 * in the same order, that `chatToolPolicy` builds its rules from - so the pane
 * can never promise, or deny, what the engine would decide otherwise. Sharing
 * that step rather than repeating its three checks is the point: the two did
 * drift once, when only the engine learned to canonicalise.
 */
export function chatReadsBlockedCause(readRoot: unknown, notebookPath: unknown): ChatReadsBlocked | null {
	const root = confineRulePath(readRoot);
	if (!root.ok) return { cause: 'workspace', ...root.refusal };
	const own = confineRulePath(notebookPath);
	if (!own.ok) {
		// Name the notebook against the spelling that ACTUALLY failed, which may be
		// the canonical one - a segment of the other spelling is not something the
		// person can find, let alone rename.
		const isNotebookName = own.refusal.kind === 'character' && own.refused !== null && own.refusal.segment === basename(own.refused);
		return { cause: 'notebook', ...own.refusal, ...(own.refusal.kind === 'character' ? { isNotebookName } : {}) };
	}
	// The notebook itself is spellable; one of the names DERIVED from it may not
	// be, and a denial that cannot be spelled for every artifact costs the reads.
	if (deniableNotebookPaths(own.canonical) === null) {
		return { cause: 'notebook', kind: 'character', segment: basename(own.canonical), isNotebookName: true };
	}
	return null;
}

/**
 * The paths a reads-on run DENIES inside its own confinement root.
 *
 * The grant says where a reply may read; this says what stays unreadable there,
 * and both come out of the one policy below so a widened grant cannot quietly
 * outrun its denials. Measured against claude 2.1.238: a `--disallowedTools`
 * rule BEATS the allow rule for a path inside the granted root (the CLI answers
 * `is_error: true` with "File is in a directory that is denied by your
 * permission settings"), a sibling file in the same root still reads fine, and
 * the denial is enforced PER FILE by the tools themselves rather than only on
 * the tool's path argument - a Grep over the granted directory for the denied
 * file's content returned "No matches found" and a recursive Glob for every
 * `.ipynb` under it returned "No files found". That last is what makes denying a
 * file actually bound Grep and Glob and not just Read, which is why every rule
 * below is emitted for EACH read tool: each can surface content independently.
 *
 * Three rules, in order:
 *
 *   1. **The CURRENT notebook and the artifacts named after it**, always - never
 *      optional, never behind a setting, and never an `.ipynb` PATTERN, because a
 *      jupytext `.py` notebook is the current notebook too. The set is built by
 *      `deniableNotebookPaths`; see there for why the derived copies are in it
 *      and why the list is by NAME rather than by file type. This is an
 *      ANSWER-QUALITY rule as much as a privacy one: the model is already handed
 *      this notebook as a curated, FRESH transcript, so a file read of it can
 *      only add (a) a STALE copy, the editor's autosave being debounced, (b) the
 *      cells the user deliberately marked `hidden_from_agent`, and (c) a second,
 *      conflicting view of the very thing it is looking at. There is no case
 *      where reading it beats the transcript it already holds.
 *   2. **`<root>/.cellar/` whole**, Cellar's own per-project state. What matters
 *      there is the checkpoint store, which snapshots full cells - hidden ones
 *      included - as one folder per notebook under `checkpoints/`, holding an
 *      index of sources + metadata plus one output sidecar per checkpoint: the
 *      same content rule 1 denies, reachable through a back door. It is denied as
 *      a DIRECTORY rather than as any one file: everything under it is Cellar
 *      runtime state the model needs none of, and a directory rule covers
 *      whatever is added there later instead of silently going stale - which is
 *      exactly what happened twice, when the outputs moved out of the index into
 *      sidecars and when the one index split into one per notebook, with no edit
 *      to this policy.
 *   3. **Every `.ipynb` FILE in the workspace**, unless the person opted OTHER
 *      notebooks in. Off (the default) the reply still reads `.py`, `.md` and
 *      data files; on, other notebooks open up while rules 1 and 2 stand either
 *      way. This is an `.ipynb` rule and nothing wider - see residual (c): it is
 *      deliberately NOT extended to `.py`/`.html` by type, which would deny
 *      exactly what this feature exists to read, and the by-NAME derivation of
 *      rule 1 is built from the CURRENT notebook's stem alone. Both a top-level
 *      and a nested form
 *      are emitted rather than relying on a leading globstar matching zero
 *      directories, which is engine-dependent and would silently leave the
 *      workspace's top-level notebooks readable.
 *
 * WHAT THIS DOES NOT COVER, stated rather than glossed, because the layer's
 * whole justification is that a hidden cell stays out of reach. Two residuals:
 *
 *   (a) A hidden cell in a DIFFERENT notebook, once the other-notebooks option
 *       is ON. That is exactly what the option decides, and it defaults OFF.
 *   (b) A derived artifact written to a NON-DEFAULT path, which a by-name rule
 *       cannot see: MCP `export_html` called with an explicit `path`, and an
 *       nbdev export module at a configured `metadata.cellar.export_target`.
 *       Neither is derivable from the notebook's name, so neither is denied.
 *   (d) A prompt-injected LEXICAL absolute path on a SYMLINKED root can still
 *       evade Grep. The whole policy is built in the canonical namespace so the
 *       child's cwd is canonical and every path the model forms itself is too
 *       (see `canonicalPath`), and the lexical spelling is denied as well - but
 *       measured, the deny binds only when the path the TOOL IS HANDED shares the
 *       rule's namespace, while the GRANT binds across both. So a workspace file
 *       whose content tells the model to Grep the `/var/...` spelling of a root
 *       Cellar canonicalised to `/private/var/...` can still reach the current
 *       notebook's cells. That is squarely this feature's threat model and it is
 *       an ACCEPTED, DELIBERATE residual, not an oversight: the alternative on
 *       the table was refusing reads outright for every non-canonical workspace
 *       path - every `/tmp` and `/var` workspace - which was judged not worth the
 *       functionality. It cannot be closed from outside the CLI.
 *   (c) ANOTHER notebook's DEFAULT-PATH exports, and any jupytext `.py`
 *       notebook - readable whether the other-notebooks option is on or OFF.
 *       Rule 3 blocks `.ipynb` files; rule 1's by-name derivation covers only
 *       the CURRENT notebook's stem. So `<other>.py` (its "Save as .py") and
 *       `<other>.html` (its `export_html`) stay readable, and since neither
 *       `export-html.ts` nor `jupytext-actions.ts` filters hidden cells, such a
 *       file carries every cell of that notebook including the hidden ones,
 *       plus outputs. A jupytext `.py` notebook is the same case with no
 *       `.ipynb` to block at all. Widening rule 3 to those file TYPES is
 *       deliberately rejected: it would deny exactly what a reads-on reply
 *       exists to read, and `.py` is what the Settings copy promises stays
 *       readable.
 *
 * So the claim this layer supports is the narrow one, and it is about THIS
 * notebook, on a root whose canonical spelling is the one in play: a hidden cell in the CURRENT notebook is unreachable through the
 * notebook file, the copies Cellar names after it, and the checkpoint store.
 * That guarantee is by-name and complete. The other-notebooks block is the
 * WEAKER, separate statement in rule 3 - `.ipynb` files only - and the two must
 * not be restated as one, nor either of them more widely.
 */
function denialPatterns(root: string, notebookTargets: readonly string[], otherNotebooks: boolean): string[] {
	const patterns = [...notebookTargets.map(rulePath), `${rulePath(root)}/${CELLAR_STATE_DIR}/**`];
	if (!otherNotebooks) patterns.push(`${rulePath(root)}/*.ipynb`, `${rulePath(root)}/**/*.ipynb`);
	return patterns;
}

/**
 * The tool policy for one run - the ONE source feeding `--tools`,
 * `--allowedTools`, `--disallowedTools`, the `system/init` assertion, the frozen
 * system prompt and the child's cwd. `{}` is the default bare session: no tools,
 * no grants, no denials.
 *
 * Reads require a confinable ROOT and a deniable NOTEBOOK PATH together - and
 * "deniable" means the notebook AND every artifact named after it can each be
 * spelled as a literal rule. Either half missing or unexpressible yields a
 * read-less policy, which is what makes "the current notebook is always denied"
 * true by construction rather than by every caller remembering to pass it: there
 * is no way to reach a granted read whose notebook denial was skipped, and none
 * whose denial pattern the matcher would glob-interpret onto some other file.
 */
export function chatToolPolicy(caps: ChatCapabilities = {}): ChatToolPolicy {
	const webSearch = caps.webSearch === true;
	// The whole policy - cwd, grant and denials - is built in the CANONICAL
	// namespace, because the deny only binds there (see `canonicalPath`). Both
	// paths go through `confineRulePath`, which owns the validate -> canonicalise
	// -> re-validate order AND is what the Settings verdict answers from, so the
	// pane and the engine cannot reach different conclusions about a path.
	const rootConfinement = confineRulePath(caps.readRoot);
	const notebookConfinement = confineRulePath(caps.notebookPath);
	const lexicalRoot = rootConfinement.ok ? rootConfinement.lexical : null;
	const root = rootConfinement.ok ? rootConfinement.canonical : null;
	const lexicalNotebook = notebookConfinement.ok ? notebookConfinement.lexical : null;
	const notebookPath = notebookConfinement.ok ? notebookConfinement.canonical : null;
	// Every path the run must be able to DENY, resolved before any grant is
	// built: null here (an un-patternable notebook name) costs the reads, so a
	// granted read whose notebook denial silently missed is unreachable.
	const notebookTargets = notebookPath === null ? null : deniableNotebookPaths(notebookPath);
	const readRoot = root !== null && notebookTargets !== null ? root : null;
	const tools: string[] = [];
	const grants: string[] = [];
	const denials: string[] = [];
	if (webSearch) {
		tools.push(WEB_SEARCH_TOOL);
		// Search takes no path scope: it has no path to scope.
		grants.push(WEB_SEARCH_TOOL);
	}
	if (readRoot && notebookTargets) {
		const pattern = readGrantPattern(readRoot);
		// BELT AND BRACES (3): also deny the LEXICAL spelling wherever it differs
		// from the canonical one. Measured insufficient on its own - a lexical
		// search path leaks whatever is in the deny list - so it is not the fix;
		// canonicalising the root is. It costs nothing and closes the case where a
		// tool is handed the other spelling of a path we already deny.
		const lexicalTargets = lexicalNotebook === null ? [] : (deniableNotebookPaths(lexicalNotebook) ?? []);
		const denied = [
			...denialPatterns(readRoot, notebookTargets, caps.otherNotebooks === true),
			...denialPatterns(lexicalRoot ?? readRoot, lexicalTargets, caps.otherNotebooks === true)
		].filter((p, i, all) => all.indexOf(p) === i);
		for (const tool of READ_TOOLS) {
			tools.push(tool);
			grants.push(`${tool}(${pattern})`);
			// Every denial is emitted for EVERY read tool: each can surface a file's
			// content independently, so a rule missing from one of them is that file
			// readable through the other two.
			for (const path of denied) denials.push(`${tool}(${path})`);
		}
	}
	return { tools, grants, denials, readRoot, webSearch };
}

/**
 * The system prompt, COMPOSED FROM PARTS: shared framing, then the one
 * capability sentence that is TRUE for what this run holds, then whichever
 * answering-style blocks the person has opted into.
 *
 * Composed rather than written out per combination, and the difference matters
 * as soon as a second axis exists: four finished strings for `reads x search`
 * become EIGHT the moment an orthogonal preference like learning mode is added,
 * and sixteen after the next one - with every capability sentence copied into
 * each, so a correction to one of them silently misses the others. Parts keep
 * one copy of each claim and make an orthogonal block a single addition.
 *
 * What has NOT changed is why the capability half is per shape rather than
 * templated: the prompt must be TRUE for what the run actually holds - the bare
 * prompt's "you cannot read files" is false for a reads-on run, and a model told
 * it cannot read while holding `Read` is a bad state.
 *
 * Nor has the byte-stability rule (see transcript.ts): the prompt is part of the
 * cached prompt prefix, so nothing time-varying or per-run may enter. Every part
 * here is a module-scope LITERAL and the composition is a pure function of
 * (shape, settings), so within one shape and one setting every run sends the same
 * bytes. Emphatically no per-run value - and NOT the confinement root, which
 * differs per install and would make every run's prefix a cache miss while
 * leaking the path into the model's context.
 *
 * Flipping a setting changes which composition is sent (one cache miss), which
 * is inherent to changing it; nothing else moves.
 *
 * The fenced-code requirement lives in the SHARED framing rather than per shape,
 * because it is capability-INDEPENDENT: it is about the reply's FORMAT, and every
 * shape's reply is read by the same notebook. It is a product contract rather
 * than style advice - a rendered code block can be lifted straight into a cell
 * (`$lib/codeBlockExtract`) and the fence's language tag is what picks that
 * cell's TYPE, so an untagged block silently becomes a Python cell and an
 * unfenced snippet gets no control at all. The model already fences most of the
 * time; stating it as a requirement is what makes the affordance reliably there.
 */
const PROMPT_FRAMING: readonly string[] = [
	'You are the AI assistant inside Cellar, a data notebook. The user message is',
	'the notebook so far, rendered as labelled blocks: [cell <id> · <kind>] holds',
	"a cell's source, [cell <id> · output] its result, [cell <id> · reply] an",
	'earlier answer of yours, and [question] is what to answer now. Answer in',
	'concise markdown. ALWAYS put code in a fenced block tagged with its language',
	'(```python, ```sql, ```markdown, ```bash): the user lifts a fenced block',
	"straight into a notebook cell and the tag picks that cell's type, so an",
	'untagged or unfenced snippet lands as the wrong kind of cell.'
];

/** The claim every reads-on shape makes about its file reach, verbatim. */
const READS_SENTENCE: readonly string[] = [
	'You can read files in the notebook\'s own workspace with Read, Glob and Grep,',
	'and only there - paths outside it are refused, so do not try. Use them to',
	'ground your answer in the real code, and say which file a claim came from.',
	'The notebook you are answering in is not readable as a file: you already have',
	'it above, fresher than any copy on disk, so do not go looking for it.',
	'You cannot write or edit files and cannot run code - never claim to have done',
	'so; when something needs running, say what to run.'
];

/**
 * The CAPABILITY sentence of each shape - the one part of the prompt that must be
 * TRUE for what the run holds. Named parts rather than four finished strings,
 * because the prompt is now COMPOSED (see `buildChatSystemPrompt`): a
 * capability-independent block like learning mode is one addition here, not a
 * doubling of the shapes.
 */
const CAPABILITY_BLOCKS = {
	/** No tools at all - the only shape that may say so. */
	bare: [
		'You have no tools and cannot run code, read files, or',
		'browse - never claim to have done so; when the notebook lacks what you would',
		'need, say what to run.'
	],
	/** Search on: same framing, capability sentence accurate for it. */
	search: [
		'Your only tool is web search - use it when the question',
		'needs current or external information, and say when a claim comes from a',
		'search result. You cannot run code or read files - never claim to have done',
		'so; when the notebook lacks what you would need, say what to run.'
	],
	/** Reads on: file reach, no search. */
	reads: [...READS_SENTENCE, 'You cannot browse the web.'],
	/** Both capabilities. */
	readsSearch: [
		...READS_SENTENCE,
		'You can also search the web when the question needs current or external',
		'information; say when a claim comes from a search result.'
	]
} as const satisfies Record<string, readonly string[]>;

/**
 * LEARNING MODE's block, appended verbatim when the person has opted in.
 *
 * The wording is the product owner's and is deliberately reproduced word for
 * word - it is an instruction to the model, not copy to be tidied, so do not
 * paraphrase it, re-punctuate it, or fold it into the framing above. It is ONE
 * part carrying its own newline, so the two sentences reach the model on the two
 * lines they were written on while everything else joins with a space.
 *
 * It is capability-INDEPENDENT, which is why it is a block rather than a fifth
 * shape: it says how to ANSWER, and every shape's answer is read by the same
 * person in the same notebook. Composed on rather than written out per shape, it
 * costs one block instead of doubling the constants each time such a preference
 * is added.
 */
export const CHAT_LEARNING_MODE_BLOCK = [
	'Could you act as a teacher and build up the ideas from first principles?',
	'Try to answer in short blocks and test my understanding, your main goal is to make me understand.'
].join('\n');

/**
 * Compose one shape's prompt: the shared framing, that shape's capability
 * sentence, then whichever answering-style blocks are on.
 *
 * Every part is a module-scope LITERAL, so the result is a pure function of
 * (shape, learning mode, the person's custom instructions) and nothing per-run can enter - which is what preserves
 * the byte-stability rule the frozen constants had: the prompt is the cached
 * prompt prefix, so within one shape and one setting every run sends the same
 * bytes. Flipping learning mode changes which composition is sent (one cache
 * miss), exactly as flipping a capability does, and is inherent to changing it.
 */
function buildChatSystemPrompt(capability: readonly string[], learningMode: boolean, customInstructions = ''): string {
	// The person's own instructions go LAST and on their own paragraph: Cellar's
	// rules above stay the frame, and the text is theirs verbatim. It comes from a
	// setting, never from a run, so the prompt is still a pure function of
	// (shape, settings) and byte-stable between runs. Empty adds nothing at all.
	const custom = customInstructionsBlock(customInstructions);
	const base = [...PROMPT_FRAMING, ...capability, ...(learningMode ? [CHAT_LEARNING_MODE_BLOCK] : [])].join(' ');
	return custom ? `${base}\n\n${custom}` : base;
}

/**
 * The four capability shapes with every answering-style block OFF - i.e. exactly
 * the strings this module has always sent. They stay EXPORTED and are what the
 * unit suite pins byte-for-byte, so a change to the composition that moved any
 * of them would fail rather than quietly reword what every existing install
 * sends.
 */
export const CHAT_SYSTEM_PROMPT = buildChatSystemPrompt(CAPABILITY_BLOCKS.bare, false);

/** The search-on variant: same framing, capability sentence accurate for it. */
export const CHAT_SYSTEM_PROMPT_WEB_SEARCH = buildChatSystemPrompt(CAPABILITY_BLOCKS.search, false);

/** The reads-on variant: file reach, no search. */
export const CHAT_SYSTEM_PROMPT_READS = buildChatSystemPrompt(CAPABILITY_BLOCKS.reads, false);

/** Both capabilities. */
export const CHAT_SYSTEM_PROMPT_READS_WEB_SEARCH = buildChatSystemPrompt(CAPABILITY_BLOCKS.readsSearch, false);

/** Which capability sentence a policy's shape takes. */
function capabilityBlock(policy: ChatToolPolicy): readonly string[] {
	if (policy.readRoot && policy.webSearch) return CAPABILITY_BLOCKS.readsSearch;
	if (policy.readRoot) return CAPABILITY_BLOCKS.reads;
	if (policy.webSearch) return CAPABILITY_BLOCKS.search;
	return CAPABILITY_BLOCKS.bare;
}

/**
 * The prompt a run sends. The capability half is decided by the SAME policy that
 * decides the argv, so the prompt can never describe a capability shape the run
 * does not have; `learningMode` is orthogonal to it - it grants nothing, so it is
 * a separate argument rather than a field on the tool policy, and it composes
 * with every one of the four shapes.
 *
 * Defaults OFF, so every caller that does not ask for it - and every existing
 * test - gets the frozen constant above, byte for byte.
 */
export function chatSystemPrompt(policy: ChatToolPolicy, learningMode = false, customInstructions = ''): string {
	return buildChatSystemPrompt(capabilityBlock(policy), learningMode, customInstructions);
}

/** The per-run inputs `chatCliArgs` accepts (all optional = today's bare run). */
export interface ChatCliOptions extends ChatCapabilities {
	/** Untrusted: constrained through `normalizeChatModel` before touching argv. */
	model?: unknown;
	/**
	 * LEARNING MODE: append the teaching block to the frozen system prompt. Only a
	 * literal `true` turns it on, the same gate the store read applies.
	 *
	 * Deliberately NOT part of `ChatCapabilities`, which is the input to
	 * `chatToolPolicy` and therefore the security seam: this grants no tool, opens
	 * no path and changes no assertion - `--tools`, `--allowedTools`,
	 * `--disallowedTools` and the cwd are byte-identical either way, and only
	 * `--system-prompt` moves. Its home beside `model` is the honest one: a per-run
	 * input that shapes argv without shaping the policy.
	 */
	learningMode?: boolean;
	/**
	 * The person's own standing instructions (Settings), appended to the system
	 * prompt. Untrusted text: cleaned and bounded by `customInstructionsBlock`
	 * before it touches argv. Like learning mode it grants nothing - only
	 * `--system-prompt` moves.
	 */
	customInstructions?: string;
	/**
	 * The policy ALREADY derived for this run. The engine passes it so one run
	 * derives exactly once: the policy reads the filesystem (`canonicalPath`), so
	 * a second derivation is a second reading, and the two could disagree if the
	 * workspace or notebook realpath moved between them - the argv would then
	 * request no read tools while the init assertion still expected three, failing
	 * the run `unsafe_init` for a reason nothing could explain to the user. Omit it
	 * and one is derived from the capabilities, which is what every test and every
	 * caps-passing caller does.
	 */
	policy?: ChatToolPolicy;
}

/**
 * The frozen argv (everything but the binary). A FUNCTION returning a fresh
 * array so no caller can mutate the shared safety boundary; the unit test pins
 * the exact contents of all four capability shapes, and `chatCliArgs()` with no
 * arguments is byte-for-byte the pre-settings argv.
 */
export function chatCliArgs(opts: ChatCliOptions = {}): string[] {
	const policy = opts.policy ?? chatToolPolicy(opts);
	return [
		'-p',
		'--tools',
		policy.tools.join(','),
		// The GRANT (see the header): `--tools` alone leaves the call
		// permission-gated in `-p` mode, so without this the opt-in is inert. Derived
		// from the SAME policy as the request and the assertion - never a wider set -
		// and omitted entirely (not passed empty) when there is nothing to grant,
		// which is what keeps the default argv byte-for-byte the pre-settings one.
		//
		// ONE argv element, comma-joined, exactly as the search shape has always
		// passed it. The read rules embed a filesystem path, so the flag's
		// "comma or space-separated" parsing is a real question: measured against
		// claude 2.1.238 with a workspace path containing a space, a comma, and the
		// adversarial segment `,Read,` (which would inject a BARE unscoped `Read`
		// grant if the value were split), confinement held in every case - the value
		// is not split inside one argv element. Pinned by the injection case in
		// `tests/unit/chat-engine-safety.test.ts`.
		...(policy.grants.length > 0 ? ['--allowedTools', policy.grants.join(',')] : []),
		// The DENIAL (see `denialPatterns`): what the grant above may NOT reach
		// inside its own root. Measured to BEAT the allow rule for a path inside
		// it, and enforced per file by the tools rather than only on their path
		// argument. Same shape rules as the grant - one comma-joined argv element,
		// derived from the SAME policy, and omitted entirely rather than passed
		// empty, which is what keeps the read-less argv byte-for-byte unchanged.
		...(policy.denials.length > 0 ? ['--disallowedTools', policy.denials.join(',')] : []),
		'--disable-slash-commands',
		'--setting-sources',
		'',
		'--strict-mcp-config',
		'--no-session-persistence',
		'--model',
		normalizeChatModel(opts.model),
		'--include-partial-messages',
		'--output-format',
		'stream-json',
		'--verbose',
		'--system-prompt',
		// The capability half comes from the policy the argv above was built from,
		// so the prompt can never describe a shape this run does not have; learning
		// mode composes onto whichever shape that is.
		chatSystemPrompt(policy, opts.learningMode === true, opts.customInstructions)
	];
}

/**
 * The cwd one run's child is spawned in: the confinement root when reads are on,
 * else the NEUTRAL `os.tmpdir()` today's runs use.
 *
 * Reads-on has to move the cwd there - the tools resolve relative paths against
 * it and default to it when given no `path`, which is how a reply reaches the
 * workspace at all - and that is a real change worth stating: the child's cwd is
 * then a directory of the user's. What it does NOT do is widen the grant, which
 * is the path rules' job and not the cwd's: measured, a cwd inside the workspace
 * with an unscoped `Read` grant still read files anywhere on disk, so the cwd is
 * never the confinement mechanism.
 */
export function chatCliCwd(policy: ChatToolPolicy): string {
	return policy.readRoot ?? tmpdir();
}

/**
 * Whether a chat child can be given a process GROUP of its own.
 *
 * POSIX `detached` calls `setsid()`, so the child leads a new session AND a new
 * process group whose id equals its pid - which is the only handle that reaches
 * what the child itself spawned. On Windows `detached` means a new CONSOLE
 * instead, and negative pids are not a thing, so that platform keeps the
 * single-process kill it always had.
 *
 * The COST of that session is stated at `abortAllChatRuns` (`chat/active.ts`):
 * it takes the tree out of the TERMINAL's group permanently, and every route
 * replacing that reach is HANDLER-based, so an app that dies without running one
 * (a crash, a SIGKILL) orphans the tree where a later terminal close cannot
 * reach it either. `chat-run-registry.js` closes that: each group is recorded
 * on disk and reaped by the next launch or `cellar cleanup`. Read both before
 * either "simplifying" this flag away or reaching for an `uncaughtException`
 * listener, which is a worse trade than the leak it looks like it fixes.
 */
const OWNS_PROCESS_GROUP = process.platform !== 'win32';

/**
 * Signal a chat run's WHOLE process tree - the CLI and everything it started.
 *
 * `child.kill()` signals ONE pid. The claude CLI spawns its own children (a tool
 * subprocess, a shell it ran), and those are what survived a stop: REPRODUCED end
 * to end, a descendant of a stopped chat run outlived the Stop press, outlived
 * the run settling, and outlived Cellar's own Ctrl-C shutdown (the launcher
 * SIGTERMs its direct children too, so nothing anywhere reached it) - it simply
 * ran on until it finished by itself. It also held the inherited stdout pipe
 * open, which is what kept node's `close` from firing and left the run settling
 * only on a 5s timer. So "stop" must address the GROUP, and the group is why the
 * child is spawned `detached`.
 *
 * `reaped` is the caller's own record that the OS has reported the child's exit.
 * Past that point the pid - and therefore the pgid that equals it - can be
 * recycled, so signalling it is no longer a positive match on anything of ours;
 * this repo refuses to kill without one (`pidReapDecision`), and the cost of
 * being wrong here is an unrelated process tree.
 *
 * STATED RESIDUAL, and it is WIDER than the escalation window - do not restate
 * it as "a descendant that ignores SIGTERM". Once `reaped` is true this sends
 * NOTHING to the group, and `child.kill()` on a reaped child is itself a no-op,
 * so no signal reaches the tree at all. Two ways in:
 *
 *   - the leader outlives the SIGTERM but is reaped before the 3s escalation, so
 *     a descendant that IGNORES SIGTERM keeps the SIGKILL it would have died on;
 *   - the leader was ALREADY reaped when `kill()` ran, which needs no stop at
 *     all: the CLI exits, a descendant holds the inherited stdout so `close`
 *     never fires, the run hangs to the chat timeout, and the kill that timeout
 *     fires signals nothing.
 *
 * Narrowing the guard on "our stdio is still open" was considered and REFUSED:
 * an open pipe proves only that SOME descendant holds a write end, and a
 * descendant that called `setsid()` holds it from OUTSIDE our group - which is
 * exactly the state in which the group is empty and its pgid recyclable, so it
 * is not evidence the group is still ours. POSIX keeps a pgid reserved only
 * while the group has members, and we have no way to observe that continuously
 * from here. The leak is therefore PRE-EXISTING (the old `child.kill()` reached
 * no descendant either) and is the deliberate side of the trade: a missed
 * SIGKILL delays one stubborn process, while a group-kill of a recycled pgid
 * destroys someone else's tree. It is also why `onLine` must go on dropping
 * everything parsed after the settle (covered in `chat-engine-safety.test.ts`),
 * and why promptness is settled on the verdict rather than on the pipe.
 *
 * A group kill that fails falls through to the single-process kill rather than
 * leaving the run unsignalled: less reach is better than none.
 */
function signalRunTree(child: ChildProcess, signal: NodeJS.Signals, reaped: boolean): void {
	const pid = child.pid;
	// `pid > 0`, never merely `!= null`: `-0 === 0`, and `process.kill(0, sig)`
	// signals the CALLER'S OWN group - this app, the launcher, the sidecar and
	// every kernel. The sign IS the primitive here, so the guard is positive.
	if (OWNS_PROCESS_GROUP && typeof pid === 'number' && pid > 0 && !reaped) {
		try {
			process.kill(-pid, signal);
			return;
		} catch {
			// ESRCH: the group is already gone, and the fallback below is then a no-op
			// too. Anything else (EPERM) is a reason to try the narrower kill, not to
			// give up on stopping the run.
		}
	}
	try {
		child.kill(signal);
	} catch {
		// already gone
	}
}

/** How many chat children may run at once, across all notebooks. */
const MAX_CONCURRENT = 3;

/** Wall-clock bound on one run (a reply, not a batch job). */
function chatTimeoutMs(): number {
	const raw = Number(process.env.CELLAR_CHAT_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : 300_000;
}

// -- tiny FIFO semaphore ------------------------------------------------------
//
// ABORTABLE, for the same reason the run registers its controller before its
// first await: a stop the user asked for must take effect at every point the run
// can be waiting, not only the ones after the child exists. A run queued behind
// `MAX_CONCURRENT` otherwise resolved only when another notebook's chat run
// ended (up to the chat timeout), holding this notebook's kernel queue slot the
// whole time with Stop appearing to do nothing.
//
// The slot accounting is a HAND-OFF: `release` passes its slot to the next
// waiter without touching `inFlight`, so an aborted waiter that never received
// one must simply leave the queue - which is exactly what it does, and why an
// abort here must not be paired with a `release()`.
let inFlight = 0;
const waiters: Array<() => void> = [];
/** True when a slot was taken (release it), false when the wait was aborted. */
function acquire(signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);
	if (inFlight < MAX_CONCURRENT) {
		inFlight++;
		return Promise.resolve(true);
	}
	return new Promise((resolve) => {
		const waiter = () => {
			signal.removeEventListener('abort', onAbort);
			resolve(true);
		};
		const onAbort = () => {
			const at = waiters.indexOf(waiter);
			if (at >= 0) waiters.splice(at, 1);
			resolve(false);
		};
		signal.addEventListener('abort', onAbort, { once: true });
		waiters.push(waiter);
	});
}
function release(): void {
	const next = waiters.shift();
	if (next) next();
	else inFlight--;
}

// -- init assertion -----------------------------------------------------------

/**
 * Why an init report is unsafe/unverifiable, or null when it proves a session
 * holding EXACTLY `expectedTools` and nothing else. An ALLOWLIST check, never a
 * relaxation: the reported `tools` must equal the requested set - a tool the
 * run did not request is a capability no assertion covered, and a requested
 * tool the CLI did not grant means the (frozen, capability-accurate) system
 * prompt no longer describes the session - both are the same fail-closed
 * verdict. The default `[]` keeps the bare path's guarantee byte-for-byte:
 * `tools` exactly empty. `mcp_servers`/`slash_commands` are asserted empty on
 * every path (`skills` empty when present). Exported for the unit test
 * (fail-closed in BOTH directions).
 */
export function initViolation(init: Record<string, unknown>, expectedTools: readonly string[] = []): string | null {
	const tools = init.tools;
	if (!Array.isArray(tools)) return `the CLI's init event did not report tools - cannot verify the session's capabilities`;
	const extra = tools.filter((t) => !expectedTools.includes(t as string));
	if (extra.length > 0) return `the CLI session has tools enabled that this run did not request (${extra.map(String).join(', ')})`;
	const missing = expectedTools.filter((t) => !tools.includes(t));
	if (missing.length > 0) return `the CLI session is missing tools this run requested (${missing.join(', ')}) - the report does not match the request`;
	for (const key of ['mcp_servers', 'slash_commands'] as const) {
		const v = init[key];
		if (!Array.isArray(v)) return `the CLI's init event did not report ${key} - cannot verify the session is bare`;
		if (v.length > 0) return `the CLI session has ${key} enabled (${v.length})`;
	}
	const skills = init.skills;
	if (Array.isArray(skills) && skills.length > 0) return `the CLI session has skills enabled (${skills.length})`;
	return null;
}

// -- failure classification ---------------------------------------------------

interface RateLimitInfo {
	status?: string;
	resetsAt?: number;
}

/** Classify a failed run's cause (exported for the unit test's error contracts). */
export function classifyChatFailure(message: string, rateLimit: RateLimitInfo | null): ChatEngineFailure {
	const limited = (rateLimit?.status && rateLimit.status !== 'allowed') || /rate.?limit|usage limit|limit reached|out of (?:usage|credits)/i.test(message);
	if (limited) {
		const resetsAt = typeof rateLimit?.resetsAt === 'number' ? rateLimit.resetsAt : undefined;
		return { kind: 'rate_limited', message, ...(resetsAt ? { resetsAt } : {}) };
	}
	if (/not logged in|logged out|no (?:auth|credential)|invalid api key|authentication|oauth|please run \/login|please log ?in/i.test(message)) {
		return { kind: 'not_signed_in', message };
	}
	return { kind: 'api_error', message };
}

// -- the engine ---------------------------------------------------------------

export const claudeCliEngine: ChatEngine = {
	async run(args: ChatEngineRunArgs): Promise<ChatEngineResult> {
		if (!(await acquire(args.signal))) return fail({ kind: 'cancelled', message: 'interrupted' }, null);
		try {
			return await runOnce(args);
		} finally {
			release();
		}
	}
};

function runOnce({
	prompt,
	configDir,
	model,
	webSearch,
	readRoot,
	notebookPath,
	otherNotebooks,
	learningMode,
	customInstructions,
	signal,
	onDelta,
	onToolCall
}: ChatEngineRunArgs): Promise<ChatEngineResult> {
	return new Promise((settleRun) => {
		if (signal.aborted) {
			settleRun(fail({ kind: 'cancelled', message: 'interrupted' }, null));
			return;
		}

		// ONE policy decides what the argv requests, what it grants, what it denies,
		// which frozen prompt is sent, where the child runs, and what the init
		// assertion requires the CLI to have reported - derived once here and
		// THREADED into the argv builder, which is what makes "the report must equal
		// the request" structural rather than two derivations that happen to agree.
		// It reads the filesystem (`canonicalPath`), so deriving it twice really can
		// answer twice.
		const policy = chatToolPolicy({ webSearch, readRoot, notebookPath, otherNotebooks });
		const expectedTools = policy.tools;

		// Hoisted so BOTH spawn-failure paths can ask whether the cwd is still
		// there: reads-on points it at a directory of the user's, which can vanish
		// between `chatReadableWorkspace()`'s check and this spawn.
		const cwd = chatCliCwd(policy);

		let child: ChildProcess;
		try {
			child = spawn(CLAUDE_BIN, chatCliArgs({ model, policy, learningMode, customInstructions }), {
				env: chatChildEnv(configDir),
				cwd,
				stdio: ['pipe', 'pipe', 'pipe'],
				// Its OWN process group, which is what makes "stop" able to reach
				// everything this run started - see `signalRunTree`. Never on Windows,
				// where `detached` means a new CONSOLE rather than a new group.
				detached: OWNS_PROCESS_GROUP
			});
		} catch (err) {
			settleRun(spawnFailure(err, cwd));
			return;
		}

		// The group is also written to DISK, so an app that dies without running a
		// handler (a crash, an OOM kill, a SIGKILL) does not orphan this tree for
		// good: the next launch or `cellar cleanup` reads it back and reaps it, with
		// both the owner and the leader identity-checked first. Synchronous and
		// right here, before the first await, so the window in which an app death
		// leaves an unrecorded tree is one `ps` wide. See `chat-run-registry.js`.
		const groupRecord = OWNS_PROCESS_GROUP ? recordChatRun(child.pid, { notebook: notebookPath }) : null;

		let engine: string | null = null;
		let sawInit = false;
		let unsafe: string | null = null;
		let aborted = false;
		let timedOut = false;
		let result: Record<string, unknown> | null = null;
		let rateLimit: RateLimitInfo | null = null;
		let stderrTail = '';
		let settled = false;
		// Pairs tool_use blocks with the tool_result blocks answering them; reports
		// each call once, and at settle reports any the run never got a result for.
		const tools = new ChatToolTracker();

		const settle = (value: ChatEngineResult) => {
			if (settled) return;
			settled = true;
			// A call whose result never arrived (a stop or a timeout landing while the
			// search/read itself ran) is still reported, once, so the reply does not
			// silently omit a tool that ran. Held to the same `unsafe` gate as every
			// other report from this session.
			//
			// Guarded because this is the ONE notification on the settle path: a throw
			// out of a caller's callback here would skip `resolve` and leave the run's
			// promise pending FOREVER, wedging that notebook's queue slot - strictly
			// worse than any wrong answer, the same rule the kernel watchdog's probe
			// follows. A run that cannot report its last calls still settles.
			if (!unsafe) {
				try {
					for (const call of tools.flush()) onToolCall?.(call);
				} catch (err) {
					console.error('[cellar-chat] reporting the final tool calls failed:', err);
				}
			}
			cleanup();
			settleRun(value);
		};

		// True once the OS has reported our child's exit, i.e. once node has reaped
		// it. Past that its pid - and therefore the process-GROUP id that equals it -
		// may be recycled by the OS, so it is no longer ours to signal: this repo's
		// standing rule is that killing REQUIRES a positive match (`pidReapDecision`),
		// and a group-kill of a recycled pgid would take down an unrelated process
		// tree. On the ordinary stop the SIGTERM precedes this and so reaches the
		// whole group; where it does NOT (a leader already reaped when `kill()` ran)
		// nothing is signalled at all - the residual is stated in full at
		// `signalRunTree`, which owns the rule.
		let reaped = false;
		child.on('exit', () => {
			reaped = true;
			// The record is dropped when the LEADER is gone, never when the run
			// settles: a stop settles on its verdict before the tree has died, and
			// dropping it then would leave a slow-to-exit leader unrecorded exactly
			// when the app may be going away. Past this point the pid is no longer
			// ours, so the record could not authorise anything anyway.
			forgetChatRun(groupRecord);
		});

		let killing = false;
		const kill = () => {
			// IDEMPOTENT, and that is load-bearing rather than tidy: `kill()` settles
			// the run below, and `settleAfterExit` parses the buffered tail, which can
			// re-enter `onLine` and reach a second `kill()` - the unsafe-init path does
			// exactly that. It also keeps a second stop (an abort landing on an
			// already-timed-out run) from arming a second escalation. The FIRST verdict
			// wins, which is the same rule `settle()` itself follows.
			if (killing) return;
			killing = true;
			signalRunTree(child, 'SIGTERM', reaped);
			const hard = setTimeout(() => {
				signalRunTree(child, 'SIGKILL', reaped);
			}, 3_000);
			if (typeof hard.unref === 'function') hard.unref();
			// Whatever is still buffered belongs to a run we have decided is over, and
			// it is a MID-STREAM fragment rather than a final line: the stdout handler
			// calls `onLine` before trimming `buf`, so at this point `buf` still holds
			// the very line that triggered the kill. `settleAfterExit`'s trailing-line
			// parse exists for the CLOSE path, where the stream really has ended, so
			// discard here rather than re-parsing what we have already read.
			buf = '';
			// SETTLE ON THE VERDICT WE ALREADY HAVE, rather than on the child's pipes.
			//
			// `kill()` runs only once one of `unsafe`/`aborted`/`timedOut` is set, so
			// the outcome is decided here and nothing the child could still say would
			// change it. Waiting for `close` (which waits for every stdio pipe to
			// drain) therefore bought nothing and cost the user real time: a stop used
			// to sit behind a 5s force-settle timer whenever anything still held
			// stdout open - MEASURED at 5.0-5.3s of spinner after the click - which is
			// exactly what "stopping a chat cell does not stop it" looks like. The
			// group kill above closes the common cause of that, but promptness must
			// not DEPEND on the kill having worked: a descendant that ignores SIGTERM
			// holds the pipe for the full escalation window, and the user asked for
			// the run to end, not for us to win a race with it.
			//
			// Settling early is safe by construction: `settle()` is idempotent, a
			// later `close` is a no-op, and `onLine` already drops everything parsed
			// after the settle - the guard the old force-settle needed for the same
			// reason. Reaping continues independently above.
			settleAfterExit(null);
		};

		const onAbort = () => {
			aborted = true;
			kill();
		};
		signal.addEventListener('abort', onAbort, { once: true });

		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, chatTimeoutMs());
		if (typeof timer.unref === 'function') timer.unref();

		const cleanup = () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
		};

		// Feed the prompt on stdin and CLOSE it (see the module header). An EPIPE
		// from a child that died first must not crash the process.
		child.stdin?.on('error', () => {});
		child.stdin?.end(prompt);

		// NDJSON line parser (partial lines buffered across chunks).
		let buf = '';
		const onLine = (line: string) => {
			// A settled run owns no accumulator any more: `run.ts` has finished and
			// persisted it. A stop settles on the VERDICT rather than on the child's
			// pipes, so stdout can still be open and still be written to afterwards,
			// and a late delta would publish a phantom frame for a cell whose run:end
			// already fired and diverge the in-memory doc from disk.
			if (settled) return;
			const trimmed = line.trim();
			if (!trimmed) return;
			let ev: unknown;
			try {
				ev = JSON.parse(trimmed);
			} catch {
				return; // not JSON - a stray warning line; skip
			}
			if (typeof ev !== 'object' || ev === null) return;
			const e = ev as Record<string, unknown>;
			switch (e.type) {
				case 'system': {
					if (e.subtype !== 'init') return;
					sawInit = true;
					if (typeof e.claude_code_version === 'string' && e.claude_code_version) {
						engine = `claude-cli/${e.claude_code_version}`;
					}
					const violation = initViolation(e, expectedTools);
					if (violation) {
						unsafe = violation;
						kill(); // fail closed: never render a reply from a capable session
					}
					return;
				}
				case 'stream_event': {
					// Nothing from a condemned - or an UNVERIFIED - session reaches the
					// cell. The CLI reports init before any delta, so this costs a healthy
					// run nothing; if that ever stopped being true the run fails closed
					// below rather than rendering text no assertion covered.
					if (unsafe || !sawInit) return;
					const inner = e.event as Record<string, unknown> | undefined;
					if (inner?.type !== 'content_block_delta') return;
					const delta = inner.delta as Record<string, unknown> | undefined;
					if (delta?.type === 'text_delta' && typeof delta.text === 'string') onDelta(delta.text);
					return;
				}
				case 'assistant':
				case 'user': {
					// Tool activity. Same gate as a delta: a condemned or unverified
					// session reports nothing, because a tool line is a claim about what
					// the run did and an unverified session cannot support one. The
					// tracker reads `is_error` off a result and DISCARDS its content -
					// see tool-lines.ts.
					if (unsafe || !sawInit) return;
					for (const call of tools.observe(e)) onToolCall?.(call);
					return;
				}
				case 'rate_limit_event': {
					const info = e.rate_limit_info as Record<string, unknown> | undefined;
					if (info) {
						rateLimit = {
							status: typeof info.status === 'string' ? info.status : undefined,
							resetsAt: typeof info.resetsAt === 'number' ? info.resetsAt : undefined
						};
					}
					return;
				}
				case 'result': {
					result = e;
					return;
				}
				default:
					return; // unknown event type: skip (see header)
			}
		};
		child.stdout?.on('data', (d: Buffer) => {
			buf += d.toString();
			let nl;
			while ((nl = buf.indexOf('\n')) >= 0) {
				onLine(buf.slice(0, nl));
				buf = buf.slice(nl + 1);
			}
		});
		child.stderr?.on('data', (d: Buffer) => {
			stderrTail = (stderrTail + d.toString()).slice(-2000);
		});

		child.on('error', (err) => settle(spawnFailure(err, cwd)));
		child.on('close', (code) => settleAfterExit(code));
		const settleAfterExit = (code: number | null) => {
			if (settled) return;
			if (buf) onLine(buf); // a final line without a trailing newline
			if (unsafe) {
				settle(fail({ kind: 'unsafe_init', message: unsafe }, engine));
				return;
			}
			if (aborted) {
				settle(fail({ kind: 'cancelled', message: 'interrupted' }, engine));
				return;
			}
			if (timedOut) {
				settle(fail({ kind: 'api_error', message: `the chat run timed out after ${Math.round(chatTimeoutMs() / 1000)}s` }, engine));
				return;
			}
			const isError = result ? result.is_error === true || result.subtype !== 'success' : true;
			if (!isError && code === 0) {
				if (!sawInit) {
					// An otherwise-successful run that never reported its session: the
					// assertion could not run, so the verdict is the same as a failed one.
					const message = 'the CLI never reported its session capabilities (no system/init event) - cannot verify the session is bare';
					settle(fail({ kind: 'unsafe_init', message }, engine));
					return;
				}
				const replyText = typeof result?.result === 'string' ? result.result : null;
				settle({ ok: true, failure: null, engine, replyText });
				return;
			}
			const message =
				(typeof result?.result === 'string' && result.result.trim()) ||
				(typeof result?.subtype === 'string' && result.subtype !== 'success' && `the CLI reported ${result.subtype}`) ||
				stderrTail.trim().split('\n').slice(-3).join(' ').trim() ||
				`the claude CLI exited ${code}`;
			settle(fail(classifyChatFailure(message, rateLimit), engine));
		};
	});
}

function fail(failure: ChatEngineFailure, engine: string | null): ChatEngineResult {
	return { ok: false, failure, engine, replyText: null };
}

function spawnFailure(err: unknown, cwd: string): ChatEngineResult {
	const code = (err as NodeJS.ErrnoException)?.code;
	if (code === 'ENOENT') {
		// A missing cwd and a missing BINARY are both ENOENT, and node reports them
		// IDENTICALLY - measured on node 22: spawning a real binary into a missing
		// cwd still yields `path: '<command>'` and `syscall: 'spawn <command>'`,
		// byte for byte what a missing binary yields. So `err.path`/`err.syscall`
		// cannot tell them apart and the only discriminator is the cwd itself,
		// asked HERE rather than before the spawn - the point is precisely that it
		// went away in between (reads-on runs the child in a directory of the
		// user's, which a delete or an unmount can take out from under us). Telling
		// someone to install a CLI they already have is a dead end, the same class
		// of defect as a remedy naming a setting that is already off.
		if (!existsSync(cwd)) {
			return fail({ kind: 'api_error', message: `the workspace directory is no longer available (${cwd})` }, null);
		}
		return fail({ kind: 'not_installed', message: 'the `claude` CLI was not found on PATH' }, null);
	}
	return fail({ kind: 'api_error', message: String(err) }, null);
}

/** Test seam: the concurrency cap (so the semaphore test can read it). */
export const CHAT_MAX_CONCURRENT = MAX_CONCURRENT;
