**Novel_Read_Web** is a self-hosted web library for novels, light novels, manga, and comics. Upload files or point it at folders, read in the browser, track progress, organize with shelves/series, and share publicly (with optional admin review). OPDS is included for e-readers.

### Features
- Formats: EPUB, PDF, MOBI/AZW/AZW3, FB2, TXT, HTML, CBZ/CBR/CB7/CBT
- Multi-user, private + public books, reading progress, shelves, series
- Full-text search, covers, damaged-file repair
- Optional Gemini metadata identification
- Admin review queue + OPDS catalog

### Requirements
- **Node.js 18+**
- Recommended system tools (Debian/Ubuntu):
  ```bash
  sudo apt update
  sudo apt install -y qpdf poppler-utils libarchive-tools p7zip-full
  ```
  - Optional (better MOBI support): `sudo apt install calibre`

### Install Node.js (if needed)

After Install

Check: `node -v` (should be ≥ 18).

### Quick start
```bash
git clone <your-repo-url>
cd Novel_Read_Web
npm install
cp .env.example .env   # or create .env
# edit .env → set ADMIN_USERNAME and ADMIN_PASSWORD
npm start
```
Open `http://localhost:3000`.

### Configuration (`.env`)
```env
ADMIN_USERNAME=admin
ADMIN_PASSWORD=a-long-random-password   # required

PORT=3000
DATA_DIR=./data
REGISTRATION=open          # open | closed
MAX_UPLOAD_MB=500
USER_QUOTA_MB=0            # 0 = unlimited

# Optional public folders
PUBLIC_FOLDER=/path/to/books

ENABLE_OPDS=true
ENABLE_CALIBRE_FALLBACK=true

# Optional
GEMINI_API_KEY=
```

Data (database + books + covers + cache) is stored in `DATA_DIR`. The admin account is created/updated from `.env` on startup.

That’s all you need to run it.