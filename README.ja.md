<img src="docs/assets/icon.png" width="96" height="96" alt="Plyfold のアイコン。2 枚のペインでできた P で、片方の角が折れている">

# Plyfold

[English](README.md) | **日本語** | [简体中文](README.zh-CN.md)

[![CI](https://github.com/Tettu0530/plyfold/actions/workflows/ci.yml/badge.svg)](https://github.com/Tettu0530/plyfold/actions/workflows/ci.yml)

Plyfold は複数のコーディングエージェントを並べて動かし、その結果を比べるためのデスクトップアプリです。既存のエージェントの CLI（Claude Code、Codex、OpenCode、Antigravity）を [Agent Client Protocol](https://agentclientprotocol.com)（ACP）で動かします。macOS と Windows で動き、Linux はプレビュー版です。

Plyfold は独自のエージェントのループを持ちません。モデルの呼び出し、ツールの実行、ファイルの編集はエージェントの CLI が行います。Plyfold は CLI を起動し、その動きを表示し、権限の確認に答え、git まわりを受け持ちます。

> この文書は英語版の [README.md](README.md) を訳したものです。内容が食い違うときは英語版が正です。

![同じ指示を受けた 2 つのセッションを並べた画面。Claude Code と Codex がそれぞれの計画に沿って、別々の worktree でテストを実行している](docs/assets/parallel-coding.png)

## 特長

- 1 つの CLI に複数のキーを持たせられます。*プロファイル*は CLI と認証情報、必要なら専用の設定ディレクトリをまとめたものです。たとえば Claude Code に `work` と `default` のプロファイルを作り、それぞれ別のキーや接続先を持たせて、セッションごとに選べます。キーは OS の認証情報ストアに保存され、エージェントには起動時の環境変数としてだけ渡します。
- エージェントはセッションごとに専用の git worktree で作業します。並行するセッションが同じファイルを編集することはなく、手元のチェックアウトもそのまま残ります。差分はエージェントの報告ではなく git から作るので、どの CLI でも同じ見え方になります。
- 同じ作業を複数のエージェントに任せて結果を比べられます。それぞれの worktree でテストを走らせて確かめ、選んだ結果をマージできます。判断の根拠も記録に残ります。

## 機能

### 候補を比べる

新しいセッションの画面で「並列比較」を選び、プロファイルを 2〜4 個選びます。それぞれが専用の worktree で同じ指示を受け、横に並んで開きます。

- 候補ごとの時間、トークン、費用、変更を並べて見られます。候補の共通点と違いの要約も出せます
- 検証コマンド（テスト、型チェック、ビルド）を各 worktree で実行できます。結果は候補のリビジョンと結びつけて保存され、候補が変わると「古い」と表示されます
- 別のエージェントに判定を頼む、候補ごとにレビューする、選んだファイルを新しい worktree にまとめる、といった操作ができます
- 選んだ候補をマージできます。過去の比較はリポジトリ、プロファイル、結果ごとに見返せます

![2 つの候補を比べている画面。共通点と違いの要約、判定、検証コマンドとその結果、候補ごとの時間、トークン、費用、変更が並び、隣に差分がある](docs/assets/compare-candidates.png)

### セッションとペイン

- GitHub のリンク（リポジトリ、ブランチ、プルリクエスト、Issue）から始められます
- サイドバーにはセッションがリポジトリごとにまとまり、状態（作業中、許可待ち、無応答、待機中、停止、エラー）が出ます
- ペインはどの方向にも分割できます（⌘\ で右、⌘⇧\ で下）。セッションやペインはドラッグで並べ替え、境界をドラッグして大きさを変えられます
- 会話にはメッセージ、思考、ツールの呼び出し、インラインの差分、エージェントの計画、動いているサブエージェントが表示されます
- サイドチャット（⌘J）ではセッションの読み取り専用のフォークを横に開いて質問できます。元のセッションは作業を続けます
- セッションを別のプロファイルに引き継いだり、ターンごとの差分を別のエージェントにレビューさせたりできます
- タスクのキューで、決めた数ずつセッションを順に動かせます
- セッションは後から開き直せます。エージェントが `session/load` に対応していれば、会話の文脈も戻ります

![テストを実行中のセッションの横にサイドチャットを開き、元の会話についての質問に答えている画面](docs/assets/side-chat.png)

### 入力欄

- model、effort、mode を切り替えられます（⇧⇥ で mode を順に切り替え）。エージェントが報告する場合は、コンテキストの使用量、トークン、tok/s、費用も表示します
- `@` で作業ディレクトリのファイルを指定し、`/` でエージェントのスラッシュコマンドを補完します
- 画像やファイルは、＋ メニュー、⌘U、貼り付け、ペインへのドロップで添付できます
- ターンの途中に打ったメッセージはキューに入り、ターンが終わると送られます

### Git と差分

- 差分のペイン（⌘⇧D）には、git から作った変更が統合と左右の 2 つの表示で出ます。行の範囲にコメントを付け、まとめて 1 回のレビュー依頼としてエージェントに送れます
- Git のペインにはブランチ、上流、プルリクエストとそのチェック、コミットの履歴が出ます。失敗したチェックのログやレビューのコメントは、選んでエージェントに渡せます。コミット、push、pull、元のブランチへのマージ、`gh` でのプルリクエストの作成、変更の破棄ができます
- worktree を Zed、Cursor、VS Code、ファイルマネージャーで開けます

### プロファイルとキー

- プロファイルごとに 3 種類の認証から選べます。CLI 自身のログイン、キーを使う公式 API、カスタムプロバイダー（ベース URL とキー）です
- 接続テストで、設定したモデルとエージェントが報告するモデルを比べられます
- ステータスバーにサブスクリプションの使用量の上限を表示します。キーが上限に達したときは別のキーに切り替え、上限が解除されたら指示を送り直します
- MCP サーバーは全プロファイルで共有することも、プロファイルごとに設定することもできます。トークンやヘッダーは OS の認証情報ストアに保存します

詳しくは [docs/agents.md](docs/agents.md)（英語）を見てください。

### 内蔵のツール

- ブラウザのペインで、エージェントが起動した dev サーバーや任意のサイトを開けます。ネイティブの WebView なので、埋め込みを禁止しているサイトも表示でき、ログインも保たれます
- セッションのフォルダでターミナルを開けます。Markdown やローカルのファイルを表示するビューアーもあります
- [Open Artifacts](https://open-artifacts.ai/) を内蔵しています。stdio の MCP に対応したエージェントにスライドやホワイトボードを作らせ、Artifacts のペインで一覧と編集ができます。アーティファクトは worktree とは別に、セッションごとに保存されます

![セッションの横の Artifacts のペインでスライドのアーティファクトを開いている画面](docs/assets/open-artifact.png)

### スマホから使う

- スマホからセッションを見て、許可や質問に答え、メッセージを送れます。対応が必要になると通知が届きます
- 自分の Tailscale のネットワークを通ります。アカウントは不要で、開発元のサーバーもありません。既定ではオフです

設定の手順とスマホでできることは [docs/remote.md](docs/remote.md)（英語）を見てください。

このほか、⌘K の検索、ターンの終了や許可の確認の通知、キーボードショートカットの変更、アプリ内の自動更新があります。ACP のメッセージはすべてイベントログに記録し、秘密の値は伏せます。

## 対応しているエージェント

| エージェント | Plyfold の起動方法 |
|---|---|
| Claude Code | `npx`（ACP アダプター） |
| Codex | `npx`（ACP アダプター） |
| OpenCode | `opencode acp`（先に `opencode` を入れておく） |
| Antigravity | 初回に ACP Registry からダウンロード。一度 `agy` でログインしておく |

ほかのエージェントは [ACP Registry](https://agentclientprotocol.com/registry)（プロファイル → エージェントを追加）か `config.toml` で追加できます。固定しているバージョン、環境変数、エージェントごとの注意は [docs/agents.md](docs/agents.md)（英語）にあります。

## インストール

macOS と Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/Tettu0530/plyfold/main/install.sh | sh
```

Windows（PowerShell）:

```powershell
irm https://raw.githubusercontent.com/Tettu0530/plyfold/main/install.ps1 | iex
```

スクリプトは最新のリリースを取得し、チェックサムを照合してからインストールします。macOS ではアプリケーションフォルダに `Plyfold.app` を入れます。Linux では `.deb`（apt がない環境では AppImage）を、Windows ではユーザーごとのインストーラーを使います。その後の更新はアプリが自動で行います。

[リリース](https://github.com/Tettu0530/plyfold/releases)から直接ダウンロードすることもできます。macOS は `.dmg`（Apple シリコンと Intel）、Windows 10/11 は `.exe` か `.msi`、Linux は AppImage か `.deb` です。

**ビルドにはまだ署名がありません。** スクリプトで取得したファイルには「インターネットからダウンロードした」という印が付かないので、OS に止められません。自分でダウンロードした場合は初回に警告が出ます。開き方はリリースノートに書いてあります。

使いたいエージェントの CLI と、そのログインか API キーも必要です。Claude Code と Codex は `npx`（[Node.js](https://nodejs.org) に同梱）があれば動きます。Git のペインからプルリクエストを作るには、[GitHub CLI](https://cli.github.com) を入れてログインしてください。

## 設定とデータの場所

| OS | フォルダ |
|---|---|
| macOS | `~/Library/Application Support/plyfold/` |
| Windows | `%APPDATA%\plyfold\` |
| Linux | `~/.local/share/plyfold/` |

| パス | 中身 |
|---|---|
| `config.toml` | プロファイル、エージェントの設定の上書き、MCP サーバー |
| `settings.json` | アプリの設定 |
| `plyfold.db` | セッション、比較、ACP のイベントログ（SQLite） |
| `remote.json` | Plyfold Remote に登録したスマホ（トークンはハッシュだけ） |
| `worktrees/` | セッションごとの git worktree |
| `profiles/<name>/` | 専用の設定ディレクトリを使うプロファイルのフォルダ |

API キーはこれらのファイルには入りません。OS の認証情報ストアに、サービス名 `plyfold` で保存します。

## ソースからビルドする

必要なもの:

- macOS、Windows 10/11、または WebKitGTK 4.1 のある Linux
- macOS は Xcode Command Line Tools。Windows は Microsoft C++ Build Tools と WebView2（Windows 11 には最初から入っています）。Linux は [Tauri の前提パッケージ](https://v2.tauri.app/start/prerequisites/#linux)と libdbus（Debian と Ubuntu では `libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev libdbus-1-dev`）、GNOME Keyring や KWallet などの Secret Service
- Rust の最新の安定版（[rustup](https://rustup.rs) で入れます）。ワークスペースは edition 2024 です
- Node.js 22.18 以降と npm
- git

```sh
git clone https://github.com/Tettu0530/plyfold.git
cd plyfold/apps/desktop
npm install
npm run tauri dev
```

`npm run tauri dev` は、ポート 1420 で Vite の dev サーバーを起動し、アプリをビルドして立ち上げます。最初の Rust のビルドには時間がかかります。`npm run tauri build` は署名なしのアプリをビルドします。

テスト:

```sh
cargo test --workspace     # リポジトリのルートで
cd apps/desktop && npm test
```

同じエンジンを画面なしで動かす開発用の CLI もあります。

```sh
cargo run -p plyfold-cli -- profiles
cargo run -p plyfold-cli -- start claude --repo /path/to/repo
```

## ディレクトリの構成

```
apps/desktop/          Tauri 2 のアプリ。React + TypeScript の画面（src/）と Rust のウィンドウ側（src-tauri/）
crates/
  plyfold-acp          ACP のクライアント（stdio の JSON-RPC）と plyfold-mock-agent
  plyfold-profile      プロファイル、認証情報の保存、組み込みのエージェントの定義
  plyfold-store        セッション、比較、イベントログ（SQLite）
  plyfold-worktree     セッションごとの worktree、差分、コミット、マージ、PR、破棄
  plyfold-core         エンジン。上のクレートをまとめ、画面にイベントを送る
  plyfold-host         ウィンドウを除いたアプリ本体。コマンド、設定、Remote、リンクしたコンピューター、ターミナル
  plyfold-i18n         エンジンのメッセージ（画面と同じ全言語）
  plyfold-cli          開発用の CLI
  plyfold-probe        エージェントをまたいだ ACP の確認とベンチマーク
docs/                  エージェントの注意、設計のメモ、i18n の決まり、調査の結果、スクリーンショット
tools/                 Liquid Glass の動きの実験と、比較の履歴のスクリプト
```

設計の判断は [DESIGN.md](DESIGN.md)（英語）にまとめています。

## 言語

画面は日本語、英語、簡体字中国語、スペイン語、ポルトガル語、フランス語、韓国語、ロシア語に対応しています。既定ではシステムの言語に合わせ、対応していなければ英語になります。設定から変更できます。

## 現状

Plyfold はまだ初期の段階です。粗いところがあり、0.x のリリースの間に `config.toml` やデータベースが変わることがあります。1.0 までの予定は [ROADMAP.md](ROADMAP.md)、リリースごとの変更は [CHANGELOG.md](CHANGELOG.md) にあります（どちらも英語）。

## 貢献

貢献を歓迎します。[CONTRIBUTING.md](CONTRIBUTING.md) と[行動規範](CODE_OF_CONDUCT.md)を読んでください。セキュリティの問題は公開の issue にせず [SECURITY.md](SECURITY.md) の手順で報告してください。

## 謝辞

Plyfold は [Tauri](https://tauri.app)、[React](https://react.dev)、[Radix UI](https://www.radix-ui.com)（[shadcn/ui](https://ui.shadcn.com) の作り方に沿う）、[Zustand](https://zustand.docs.pmnd.rs)、[Agent Client Protocol](https://agentclientprotocol.com) の上に作られています。書体の [Geist と Geist Mono](https://vercel.com/font)（SIL Open Font License 1.1）、[Lucide](https://lucide.dev) のアイコン（ISC）、[Simple Icons](https://simpleicons.org) のエージェントのロゴ（CC0）を同梱しています。製品名とロゴはそれぞれの所有者のものです。Plyfold は Anthropic、OpenAI、Google、OpenCode プロジェクトとは関係ありません。

スクリーンショットのセッションと数値は架空のものです。

## ライセンス

[MIT](LICENSE)
