# 𝗚𝗠 𝗚𝗔𝗜𝗬𝗔 — WhatsApp Bot v3.0.0 (24/7 Guide)

**WhatsApp** සහ **WhatsApp Business** (Android / iOS / PC) සඳහා සකස් කළ වේගවත් Node.js (`@whiskeysockets/baileys`) බොට් එකකි.

## 1. අන්තර්ගත ගොනු (Files)

* `index.js` — බොට් එකේ සම්පූර්ණ Node.js code එක (`v3.0.0`)

* `package.json` — අවශ්‍ය Node.js packages සහ startup script එක (`libsignal: 6.0.0` override සහිතව)

* `config.json` — සැකසුම් සුරැකෙන ගොනුව (Prefix, Work Type, Auto React, React Mode, Owner React, Bot Logo, Sudo List)

* `Procfile` — start command (`web: node index.js`)

## 2. Bot Hosting මත Run කරන විදිහ

1. [**https://bot-hosting.net/login**](https://bot-hosting.net/login) වෙත Log in වී අලුත් **Node.js** server එකක් සාදන්න.

2. `GM_GAIYA_WhatsApp_Bot.zip` unzip කරලා ප්‍රධාන ගොනු (`index.js`, `package.json`, `config.json`, `Procfile`, `README.md`) upload කරන්න.

3. Startup File / Run command එක ලෙස `index.js` (`node index.js`) තෝරලා **Start** කරන්න.

4. Console එකේ packages install වී `WhatsApp Ready!` පෙන්වන තුරු මොහොතක් රැඳී සිටින්න.

## 3. WhatsApp Link (Pair Code) කරන විදිහ

1. **Phone එකේ** WhatsApp → **Linked devices** → **Link a device** → **Link with phone number instead** වෙත යන්න.

2. **`bot-hosting.net` Console** එකේ **`App input`** tab එකේ (හෝ Web Pair Code UI එකේ) ඔයාගේ WhatsApp නොම්බරය country code එකත් එක්ක (`+` නැතුව) දීලා Enter කරන්න.

   * *උදාහරණය:* `+947XXXXX92` වෙනුවට `947XXXXX92` ලෙස ලබා දෙන්න.

3. Console එකේ / Web UI එකේ ලැබෙන **8-character Pair Code** එක Phone එකේ ඇතුළත් කරන්න.

4. Link වූ පසු බොට් **24/7** ක්‍රියාත්මක වන අතර ඔටෝමැටික්ව බොට් ගෘප් එකට join වේ.

## 4. කමාන්ඩ් ලැයිස්තුව (සරලව)

### සාමාන්‍ය කමාන්ඩ්

1. `.alive` — බොට් විස්තර (Uptime, RAM, CPU, Storage, OS, Version, Settings) පෙන්වන්න

2. `.ping` — බොට් වේගය (ms) සහ Uptime බලන්න

3. `.owner` — Owner Contact Card එක ලබා ගන්න

4. `.jid` — දැනට ඉන්න Group / Inbox එකේ JID එක බලන්න

5. `.menu` — කමාන්ඩ් මෙනුව පෙන්වන්න

### සැකසුම් කමාන්ඩ් *(Account Owner / Bot Owner / Sudo)*

 6. `.setting` — විනාඩි 10 ක් එකම මැසේජ් එකට `1`–`8` reply කරලා settings වෙනස් කරන්න පුළුවන් panel එක *(අවසන් කරන්න `0`)*

 7. `.setprefix !` — Prefix එක වෙනස් කරන්න *(default: `.`)*

 8. `.worktype 1|2|3|4` — බොට් වැඩ කරන ආකාරය:

    * `1` = Private Mode 👤

    * `2` = Inbox Only 👥

    * `3` = Groups Only 🫂

    * `4` = Public (Groups & Inbox) 🌐

 9. `.react on` / `.react off` — Auto React ON/OFF කරන්න

10. `.reactmode 1|2|3` — Auto React වැටෙන්න ඕන තැන:

    * `1` = Inbox Only 👤

    * `2` = Groups Only 🫂

    * `3` = Group & Inbox 🌐

11. `.setreact ❤️,👑` — මාරුවෙන් මාරුවට වැටෙන Auto React emojis වෙනස් කරන්න

12. `.setlogo <url>` — Bot Logo එක වෙනස් කරන්න *(හෝ රූපයකට Reply කර `.setlogo`)*

13. `.ownerreact on` / `.ownerreact off` — Owner React ON/OFF කරන්න

14. `.setownerreact 🙍‍♀️` — Owner React emoji වෙනස් කරන්න

15. `.restart` — Container එක off නොකර බොට් එක පමණක් Restart කරන්න

### Sudo පාලන කමාන්ඩ් *(Account Owner / Bot Owner / Sudo)*

16. `.addsudo 947XXXXX92` — වෙනත් නොම්බරයකට සම්පූර්ණ බොට් පාලනය දෙන්න *(එකපාර නොම්බර් කිහිපයක්: `.addsudo 947XXXXX11,947XXXXX22` හෝ මැසේජ් එකකට Reply කරන්න)*

17. `.listsudo` — Add කරලා තියෙන Sudo නොම්බර් ලැයිස්තුව බලන්න

18. `.delsudo 947XXXXX92` — Sudo නොම්බරයක් ඉවත් කරන්න

## 5. ආරක්ෂාව & පාලන අවසරය

* Settings, Sudo සහ Restart කමාන්ඩ් පාවිච්චි කරන්න පුළුවන් **Linked Account Owner**, **Bot Owner**, සහ **`.addsudo`** මඟින් add කළ නොම්බර් වලට පමණි.

* **Sudo** අංක හඳුනාගැනීම WhatsApp **`@lid`** සහ සාමාන්‍ය phone number දෙකෙන්ම ස්වයංක්‍රීයව සිදු වේ.

* සියලුම සැකසුම් `config.json` ගොනුවේ atomic backup සමඟ ආරක්ෂිතව සුරැකේ.