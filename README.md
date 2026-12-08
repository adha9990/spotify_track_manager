# Spotify 收藏年鑑

在本機瀏覽 Spotify「我的最愛」與歌單。「歌曲來源」可在全部收藏和任一歌單之間切換。歌單中的每筆曲目依照原本的位置顯示。

## 啟動

需要 Node.js 22 以上與 pnpm。請在專案根目錄執行以下指令。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

開啟 [http://127.0.0.1:8888](http://127.0.0.1:8888)，按「連線 Spotify」並在 Spotify 頁面授權。Node.js 服務停止後，下次啟動時需要重新登入。清理紀錄依 Spotify 帳號存在專案的 `.cache/`。

| 頁籤 | 操作 |
| --- | --- |
| 歌曲 | 選擇全部收藏或一張歌單。在「重新整理」旁按「比對相似歌曲」，查看目前來源中符合門檻的相似群組。 |
| 失效歌曲 | 查找仍需替代的曲目。收藏中已有同 ISRC、同藝人版本或同名可播放曲目時，可展開查看對應版本。 |

「尋找替代」會用原曲的歌名、主要藝人與 ISRC 搜尋可播放候選，再使用「比對相似歌曲」的向量資料庫與評分。相同 ISRC 直接為 100%。其他有兩筆獨立音訊向量的版本依相似度排序，預設門檻為 90%。缺少音訊向量的候選會列在「待試聽確認」。

Spotify 的歌單曲目 API 開放給歌單擁有者與協作者。歌單中的曲目可透過連結在 Spotify 開啟。

載入或重新整理歌曲來源時，瀏覽器會在本機 IndexedDB 建立歌名索引，並保存比對使用的 ISRC、藝人、專輯和時長。按「比對相似歌曲」或「尋找替代」時，服務才按 Spotify 曲目 ID 取得預先算好的 CLAP 歌曲音訊向量。兩個入口與文字找歌共用同一份本機音訊快取。歌曲對歌曲比對無須安裝模型，「比對相似歌曲」的預設門檻為 70%。

有效 ISRC 相同的兩首歌曲直接得到 100%。其餘配對的曲目資料分數會比對歌名與藝人，已有曲目資料配對且專輯名稱相同時加 2 分。兩首都有 CLAP 音訊向量時，合計 90% 的音訊餘弦相似度與 10% 的曲目資料分數。缺少音訊配對時，曲目資料占 100%。兩首的時長都已知時，再用毫秒計算「較短時長 ÷ 較長時長」並乘上前述分數。同一 Spotify 曲目重複出現在歌單、時長一致時也會得到 100%。

歌單中的重複曲目會顯示各自的位置。從相似結果移除一個收藏版本後，視窗會列出這組仍在收藏的其他版本。

## 用文字或哼唱搜尋歌曲

在「歌曲來源」選歌單或「全部收藏」，搜尋框可直接輸入歌名、藝人、專輯或一段歌詞。首次開啟來源時，程式會用歌名、藝人、專輯與時長向 [LRCLIB](https://lrclib.net/docs) 查詢，將已配對的歌詞存入該帳號的本機 SQLite 全文索引。索引逐首建立並顯示涵蓋數量，已收錄的歌曲立即可查。歌詞可用繁體、簡體或英文搜尋，命中時會在歌名下顯示片段。

在頁面右上角開啟「模型管理」，可分別安裝以下功能。視窗會先顯示下載大小，按「下載並安裝模型」才會取得權重。一般文字搜尋可以直接使用。

| 功能 | 查詢與資料來源 | 選用模型下載量 |
| --- | --- | ---: |
| 歌曲聲音 | 輸入「低沉的鋼琴獨奏」等描述。以同一個 CLAP 模型的文字、音訊向量比對目前來源的 Spotify 曲目，純音樂也能參與。 | 約 624 MB，含本機中譯英 |
| 歌詞意涵 | 輸入「懷念故鄉」等概念。模型將查詢文字與已收錄歌詞分段編碼，結果會顯示語意最接近的片段。 | 約 135 MB |
| 哼唱辨識 | 錄音或上傳哼唱，以旋律找歌。 | 約 20.7 MB |

「全部」會合併各項搜尋的排名並標示命中來源。「歌曲聲音」使用 [TalkPlay 預先計算的音訊向量](https://huggingface.co/datasets/talkpl-ai/TalkPlayData-Extra-audio-laion_clap)，依 Spotify 曲目 ID 取得需要的向量並在本機快取；歌單涵蓋率取決於該資料集收錄的版本。聲音查詢使用 [LAION-CLAP Music 的文字編碼器](https://huggingface.co/muzaiten/clap-htsat-base-onnx)，中文描述先由 [OPUS-MT](https://huggingface.co/Helsinki-NLP/opus-mt-zh-en) 在本機翻譯。「歌詞」可同時搜尋原文字句與詞意，語意模型為 [multilingual MiniLM](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2)。系統會分別顯示兩種資料的涵蓋數。

按搜尋框旁的麥克風，允許錄音後哼唱，再按「停止錄音並搜尋」。錄滿 30 秒會自動搜尋。也可上傳 2 至 30 秒、15 MiB 以內的錄音，包含瀏覽器可解碼的 WAV、MP3 或 M4A。搜尋結果依旋律相似度列出目前來源內最多五首候選，也可依藝人或已知的演唱語言縮小範圍。

哼唱使用 [hum2song E2b 權重](https://huggingface.co/luigir5/hum2song)（作者 Luigi Rivolta，CC BY 4.0）。首次比對特定曲目時會連網取得參考旋律譜。錄音只在瀏覽器和本機 Node.js 程序處理。模型和已取得的旋律資料快取在 `.cache/humming/`。結果中的時間指向參考旋律譜上的片段起點，編曲不同時可能和 Spotify 播放時間有落差。

本機研究版採用 [BiMMuDa](https://github.com/madelinehamilton/BiMMuDa) 與 [POP909](https://github.com/music-x-lab/POP909-Dataset) 的公開轉譜。能配對到轉譜的曲目才會參與排名；同一首歌在歌單裡的各個位置都會列出。兩個資料集的曲目覆蓋有限，特別是較新的發行或不同版本。Spotify 僅提供歌單與曲目資訊。發佈或商用須另外確認各作品及轉譜的權利。

## Spotify 應用程式設定

預設沿用專案的公開 Client ID。可以在專案根目錄的 `.env` 設定 `SPOTIFY_CLIENT_ID` 來使用自己的 Spotify App。到 [Spotify Developer Dashboard](https://developer.spotify.com/dashboard) 為 App 選擇 Web API 和 Web Playback SDK，將 Redirect URI 設成 `http://127.0.0.1:8888/callback`。Development Mode 的 App 擁有者需有 Premium，其他使用者須加入該 App 的允許清單。

網頁播放需要 Spotify Premium 與支援加密媒體的瀏覽器。連線 Spotify 後，按底部的播放鍵會從目前列表第一首可播放曲目開始，也可在列表中指定起播歌曲。歌單依 Spotify 歌單順序播放，全部收藏一次最多排入所選歌曲及後續 99 首可播放歌曲。

## 開發

```sh
pnpm dev
pnpm test
pnpm typecheck
pnpm lint
```

開發時 Vite 使用 `127.0.0.1:8888`，將 API 和 OAuth 回呼代理到 Fastify 的 `127.0.0.1:8765`。打包後由 Fastify 同時提供 React 網頁與 API。

要用範例資料查看網頁，可以在兩個終端機分別執行以下指令，再開啟同一個本機網址。

```sh
node apps/frontend/mock-server.mjs
pnpm dev:frontend
```
