<p align="center">
  <img src="docs/assets/kucode-logo.png" alt="KuCode — 空間に、書く。 A code editor for spatial computing." width="620" />
</p>

# KuCode

*A code editor for spatial computing.*

XREAL AURA をはじめとする Android XR 向けの、Visual Studio Code ベースの開発環境です。  
単一の APK をインストールするだけで内蔵の **Debian 12 (`arm64`) + `openvscode-server`** がローカル起動し、物理キーボードとマウス／トラックパッドですぐにコードを書き始められます。

---

## 主な特徴

- **APK 1 本で完結する Linux 開発環境**  
  PRoot（16KB ページ対応）・永続 Debian 12 (`arm64`)・`openvscode-server` を内蔵。Termux などの別途導入は不要で、APK 更新後も Debian パッケージ・`/root`・`/workspace` は保持されます。
- **AI エージェント (ACP) チャット内蔵**  
  Google Antigravity CLI (`agy acp`) を既定に、GitHub Copilot CLI / Gemini CLI / Claude Code / Codex CLI / OpenCode などの ACP v1 エージェントとエディタ内で直接やり取りできます。
- **空間デスクトップ最適化 UX**  
  物理キーボード＆マウス前提のシンプルな 2D 空間ウィンドウ設計。OST 純黒／VST 暗灰テーマ、表示スケール切替、Android「Files」アプリからの `/workspace` 直接アクセス、ホストクリップボード連携を備えています。
- **セルフホスト開発・診断支援**  
  `kucode` CLI および `kucode-android` 拡張によるビルド／APK インストール／起動連携、OpenTelemetry 準拠の Flight Recorder（AI 向け診断バンドル出力）を内蔵しています。

---

## クイックスタート

### 1. インストール

[GitHub Releases](https://github.com/koduki/kucode/releases) から署名済みの **`kucode-release.apk`** を取得してインストールします。

```bash
adb install -r kucode-release.apk
```

> **注意**: `kucode-debug.apk`（`debuggable = true`）は開発・検証専用です。`adb shell run-as` でアプリ内ファイルへアクセス可能なため、`~/.ssh` や認証トークンを保存する日常利用には署名済み Release APK を使用してください。

初回起動時に内蔵ランタイムが自動展開され、`http://127.0.0.1:18765` でローカル起動したエディタへ自動接続します（2 回目以降は展開済み環境を再利用）。

### 2. 基本操作

| 操作 | 方法 |
| --- | --- |
| AI エージェント (ACP) チャットを開く | 左端 **KuCode** アイコン → **AI エージェント (ACP)** |
| 選択範囲を AI チャットへ送る | `Ctrl+Shift+I` または右クリックメニュー |
| クイックオープン / 保存 / タブを閉じる | `Ctrl+P` / `Ctrl+S` / `Ctrl+W` |
| 統合ターミナルを開閉 | `Ctrl+J` |
| ターミナルのコピー / 貼り付け | 選択後右クリック（または `Ctrl+Shift+C`） / `Ctrl+Shift+V`（CLI: `kucode-copy` / `kucode-paste`） |
| 表示スケール・OST / VST テーマ切替 | 左端 **KuCode** アイコン |
| 実機チェック / セッション診断 (AI 用) / 管理画面 | 左端 **KuCode** アイコン、または `Ctrl+Alt+D`（CLI: `kucode doctor` / `kucode logs`） |

### 3. CLI ツール・AI エージェントの導入（統合ターミナル）

```bash
# Google Antigravity CLI (既定 ACP エージェント)
kucode-install-agy && agy acp --login

# GitHub Copilot CLI (ACP)
kucode-install-copilot && copilot login

# 一般的な開発ツール
apt update && apt install -y ca-certificates git gh curl openssh-client
```

`/root` 配下（`~/.ssh`, `~/.gitconfig`, `~/.config`, `~/.local/bin` 等）および Debian 環境は永続化されます。

---

## ローカルビルド

前提: JDK 17+、Android SDK（`compileSdk = 36`, Build-Tools `35.0.0`）、`python3`、`node`

```bash
# 1. ピン留め済みランタイム資産（PRoot / Debian rootfs / openvscode-server）を取得・検証
python3 scripts/runtime-assets.py fetch --lock runtime-assets.lock.json

# 2. ガード・テストを実行
node scripts/guards/run-all-guards.mjs
node --test tests/*.test.cjs
python3 -m unittest discover -s tests -p test_runtime_assets.py -v

# 3. Android ユニットテスト & APK ビルド
cd android
./gradlew :app:testDebugUnitTest :app:testDebugMediumUnitTest :app:assembleDebug
```

署名済み Release APK をビルドする場合は、キーストアの環境変数を指定して `:app:assembleRelease` を実行します。

```bash
ANDROID_KEYSTORE_PATH=/path/to/release.keystore \
ANDROID_KEYSTORE_PASSWORD='...' \
ANDROID_KEY_ALIAS='kucode' \
ANDROID_KEY_PASSWORD='...' \
  ./gradlew :app:assembleRelease
```

ランタイム資産自体を NDK / Docker から再生成する手順は [`docs/self-host-runtime-assets.md`](docs/self-host-runtime-assets.md) を、XREAL AURA 実機上でのセルフホスト検証手順は [`docs/aura-self-host-acceptance.md`](docs/aura-self-host-acceptance.md) を参照してください。

---

## 名前の由来

**KuCode**（くうこーど / *"koo-code"*）は、**空（くう）** に二つの意味を重ねています。

- **空間** — 目の前の空間に浮かべてそのまま書けるエディタ。
- **空海** — 「弘法は筆を選ばず」の能筆家である空海にあやかって。

さらに、KuCodeはスワヒリ語の口語表現でも不定詞の接頭辞 `ku-` と `code` を合わせた *kucode* が「プログラミングをする（to code）」の意味で使われています。

まさしく、空間コンピューティングに向けのエディタな感じですばらですね！

---

## ドキュメント & ライセンス

| ドキュメント | 内容 |
| --- | --- |
| [`spec.md`](spec.md) | 製品仕様・アーキテクチャ・検証ゲート |
| [`docs/adr/`](docs/adr/README.md) | 設計判断記録（ADR-0001〜0014） |
| [`docs/aura-self-host-acceptance.md`](docs/aura-self-host-acceptance.md) | AURA 実機セルフホスト受け入れ手順・CLI 契約 |
| [`docs/self-host-runtime-assets.md`](docs/self-host-runtime-assets.md) | ランタイム資産の生成・ロック管理手順 |
| [`AGENTS.md`](AGENTS.md) | リポジトリマップ・AI エージェント向け開発規約 |
| [`LICENSE`](LICENSE) / [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) | MIT ライセンス / 同梱 OSS 表記（ライセンス全文は APK 内蔵） |
