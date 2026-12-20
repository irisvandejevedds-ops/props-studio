Product & Technical Brief: Props Studio (originally Process–RACI Studio)
1. Executive Summary & Feasibility
Building a unified tool to view, edit, validate, and convert linked process diagrams and RACI matrices across Windows, Linux, GitHub, Obsidian, and Notion is viable when architected as a single local-first web core with thin storage adapters.
v1 Focus (Windows + GitHub): Delivers immediate local folder and repository workflows using a shared TypeScript/React core.
Future Expansion (Linux, Obsidian, Notion): Reuses the exact same UI, canonical data model, and format codecs with minimal platform-specific wrapper code.
Conversion Strategy: Rather than attempting lossless conversion across every proprietary diagram format on day one, the application normalizes inputs into a canonical internal representation (IR) and rolls out format codecs in tiers with explicit loss warnings where geometry or metadata cannot map 1:1.
2. Core Objective
Provide a lightweight, split-pane workspace that points directly at any local folder or GitHub repository to render and edit process flows alongside RACI accountability matrices—eliminating visual clutter while keeping governance data synchronized.
3. User Experience & Interface Layout
Directory Explorer (Left Drawer, Collapsible):
Browses local directories or repository trees.
Automatically pairs matching process and RACI files (via naming conventions, shared IDs, or optional manifest metadata).
Displays real-time validation badges (e.g., missing Accountable owner, unlinked step IDs).
Process Canvas (Main Pane):
Interactive node-and-edge diagram editor supporting pan/zoom, step creation, decision gates, edge routing, and swimlane grouping.
Block Inspector (Contextual Popover / Drawer):
Clicking any process step opens inline controls to inspect and edit its R, A, C, and I role assignments, step description, SLA/notes, and custom attributes without crowding the diagram canvas.
RACI Matrix (Right Side-Pane, Minimizable):
Full interactive matrix synchronized bidirectionally with the process canvas:
Selecting a diagram node highlights and scrolls to its RACI row.
Selecting a matrix row centers and highlights the corresponding diagram node.
Supports filtering by role, assignment type (R, A, C, I), or validation warnings.
4. System Architecture
4.1 Canonical Internal Model (IR)
All supported file formats parse into—and serialize from—one unified in-memory state:
ProcessGraph:
nodes[]: { id, label, type, lane, position: { x, y }, metadata }
edges[]: { id, source, target, condition, label }
RaciMatrix:
roles[]: { id, name, department }
assignments[]: { step_id, role_id, code: 'R' | 'A' | 'C' | 'I' }
ValidationEngine:
Flags steps with 0 or >1 Accountable (A) assignments.
Flags steps lacking at least one Responsible (R) owner.
Flags orphaned step_id references between the diagram and the RACI table.
4.2 Pluggable Storage Adapters (IStorageAdapter)
A uniform storage interface decouples the UI and parsers from where files live:
interface IStorageAdapter {
  listTree(rootPath: string): Promise<FileNode[]>;
  readFile(path: string): Promise<string | ArrayBuffer>;
  writeFile(path: string, content: string | ArrayBuffer): Promise<void>;
  watchChanges?(callback: (event: FileChangeEvent) => void): () => void;
}


Platform
Adapter Implementation
Mechanism
Windows & Linux (Local)
LocalDirectoryAdapter
Browser File System Access API or lightweight desktop wrapper (Tauri 2.0) reading/writing local directories directly.
GitHub
GitHubRepoAdapter
Hosted static web app communicating with the GitHub Contents / Git Trees REST API via Personal Access Token or GitHub App.
Obsidian
ObsidianVaultAdapter
Thin Obsidian community plugin mounting the React UI in a custom workspace leaf and reading/writing via app.vault.
Notion
HostedWebEmbedAdapter
Hosted /embed web view backed by a GitHub repository or synced via the Notion API.

4.3 Format Parser & Exporter Registry (IFormatCodec)
Tier 1 (v1 — Lossless / Round-Trip):
Canonical JSON / YAML bundle (.raci.json, .raci.yaml)
Mermaid (flowchart / graph with embedded step IDs)
CSV & Excel (.csv, .xlsx) for RACI tables
Literate Markdown (.md combining YAML frontmatter, Mermaid diagram block, and Markdown RACI table—ideal for GitHub & Obsidian)
Tier 2 (v2 — Visual XML):
BPMN 2.0 XML (.bpmn)
Draw.io XML (.drawio) preserving node IDs and custom shape metadata
Tier 3 (v3 — Best-Effort Import/Export):
Microsoft Visio (.vsdx), PlantUML, and Graphviz DOT, accompanied by an explicit pre-export diff/warning when layout geometry or multi-role fields cannot map 1:1.
5. Phased Rollout Plan
Phase
Target Scope
Key Deliverables
Phase 1: Core + Windows & GitHub
Local folder mode (Windows) + GitHub repo mode; split-pane canvas + collapsible RACI side pane; block inspector; Tier 1 codecs.
Functional local/web app, live RACI validation rules, seamless Tier 1 conversion.
Phase 2: Linux Packaging + Tier 2 Codecs
Cross-platform desktop builds (Windows .exe/.msi & Linux .AppImage/.deb via Tauri); BPMN 2.0 and .drawio XML codecs.
Native Linux desktop parity and enterprise diagram interoperability.
Phase 3: Obsidian & Notion Integrations
Obsidian community plugin for in-vault editing; Notion embed mode with GitHub/Notion sync.
Native knowledge-base workflows inside Obsidian vaults and Notion pages.


