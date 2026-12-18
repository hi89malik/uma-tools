// Import veterans into the Umalator's saved umas, from an UmaExtractor data.json or a digitan.fans stables.json (a picker
// lets you choose which ones to save), or by looking up a
// 9-digit in-game Partner ID ("Load from Partner ID" in each uma's Save & load menu, which also loads it into that slot).
//
// This is a standalone add-on: it does not depend on the main bundle. It converts each exported game record into the
// Umalator's serialized uma format and writes it to the same IndexedDB store that "Save & load" reads from, so imported
// umas show up in the save manager and can be loaded into either slot.
//
// Accepted input (JSON file):
//   - digitan.fans "Export" stables.json: an array of raw game records (card_id, speed, ..., skill_array, ...)
//   - a single raw game record
//   - digitan.fans API responses ({source, id, gameJson}) or stable entries ({data: {gameJson}}), alone or in an array
(function () {
	'use strict';

	const SCRIPT_URL = document.currentScript ? document.currentScript.src : location.href;
	const dataUrl = (name) => new URL(name, SCRIPT_URL).href;

	// game aptitude values are 1..8 for G..S
	const APTITUDE_LETTERS = ' GFEDCBAS';
	const STRATEGIES = ['Nige', 'Senkou', 'Sasi', 'Oikomi'];
	// order used by the Umalator: short mile medium long nige senkou sasi oikomi turf dirt
	const APTITUDE_KEYS = [
		'proper_distance_short', 'proper_distance_mile', 'proper_distance_middle', 'proper_distance_long',
		'proper_running_style_nige', 'proper_running_style_senko', 'proper_running_style_sashi', 'proper_running_style_oikomi',
		'proper_ground_turf', 'proper_ground_dirt'
	];

	// Where Partner ID lookups go. {id} is replaced by the 9-digit Partner ID. The response must be digitan.fans' format
	// ({source, id, gameJson} or a raw game record). digitan.fans only answers browsers on its own site unless its owner
	// allows this one, so this can be pointed at a proxy instead by setting window.DIGITAN_LOOKUP_URL before this script.
	const LOOKUP_URL = window.DIGITAN_LOOKUP_URL || 'https://www.digitan.fans/api/partners/{id}';

	let dataPromise = null;
	function loadData() {
		if (dataPromise == null) {
			dataPromise = Promise.all([
				fetch(dataUrl('umas.json')).then(r => r.json()),
				fetch(dataUrl('skill_meta.json')).then(r => r.json())
			]).then(([umas, skillmeta]) => ({umas, skillmeta}));
		}
		return dataPromise;
	}

	function isGameRecord(x) {
		return x != null && typeof x == 'object' && Number(x.card_id) > 0 && 'speed' in x;
	}

	function collectRecords(json) {
		const out = [];
		(function walk(x) {
			if (Array.isArray(x)) {
				x.forEach(walk);
			} else if (isGameRecord(x)) {
				out.push(x);
			} else if (x != null && typeof x == 'object') {
				if (x.gameJson) walk(x.gameJson);
				else if (x.data) walk(x.data);
				else if (x.entries) walk(x.entries);
			}
		})(json);
		return out;
	}

	function aptitudeLetter(n) {
		n = Math.round(Number(n));
		if (!Number.isFinite(n)) n = 1;
		return APTITUDE_LETTERS[Math.min(Math.max(n, 1), 8)];
	}

	function uniqueSkillForUma(outfitId, starCount) {
		// same formula as components/HorseDefTypes.ts
		const i = +outfitId.slice(1, -2), v = +outfitId.slice(-2);
		return (10000 * (1 + 9 * +(starCount > 2)) + 10000 * (v - 1) + i * 10 + 1).toString();
	}

	function bestIndex(values, preferred) {
		let best = -1;
		values.forEach((v, i) => {
			if (best == -1 || v > values[best] || (v == values[best] && i == preferred)) best = i;
		});
		return best;
	}

	// returns {uma, title, score, warnings} or throws
	function convertRecord(rec, {umas, skillmeta}) {
		const warnings = [];
		const outfitId = String(rec.card_id);
		const chara = umas[outfitId.slice(0, 4)];
		const outfit = chara && chara.outfits[outfitId];
		if (!outfit) {
			throw new Error(`outfit ${outfitId} is not in this version of the Umalator's data`);
		}
		const starCount = Math.min(Math.max(Math.round(Number(rec.rarity)) || outfit.rarity || 3, 1), 5);

		const aptValues = APTITUDE_KEYS.map(k => Math.round(Number(rec[k])) || 1);
		const aptitudes = aptValues.map(aptitudeLetter);

		// running style isn't part of the record, so pick the best style aptitude, preferring the outfit's default style on ties
		const stratIdx = bestIndex(aptValues.slice(4, 8), outfit.strategy - 1);
		const strategy = STRATEGIES[stratIdx];
		// the track isn't known yet either, so use the best distance and surface aptitudes
		const distanceAptitude = aptitudes[bestIndex(aptValues.slice(0, 4), -1)];
		const surfaceAptitude = aptitudes[8 + bestIndex(aptValues.slice(8, 10), 0)];
		const strategyAptitude = aptitudes[4 + stratIdx];

		const uid = uniqueSkillForUma(outfitId, starCount);
		const minLv = starCount % 3 + Math.floor(starCount / 3);
		let uniqueLv = minLv;
		const skills = [];
		const seenGroups = new Set();
		let skipped = 0;
		(rec.skill_array || []).forEach(s => {
			const id = String(s.skill_id);
			// the uma's own unique (1xxxx for 1-2★, 1xxxxx for 3★+) is added below so that it matches the star count, like the Umalator does
			if (/^1\d{4,5}$/.test(id)) {
				if (s.level != null) uniqueLv = Math.round(Number(s.level));
				return;
			}
			const meta = skillmeta[id];
			if (!meta) { ++skipped; return; }
			// the Umalator keeps one skill per group (e.g. the gold version replaces the white one)
			const isDebuff = meta.iconId[0] == '3';
			if (!isDebuff && seenGroups.has(meta.groupId)) {
				const prev = skills.findIndex(x => skillmeta[x].groupId == meta.groupId);
				// keep the better one (gold over white, ◎ over ○), using the same score the Umalator ranks umas with
				const pm = prev != -1 && skillmeta[skills[prev]];
				if (pm && (meta.score > pm.score || (meta.score == pm.score && +id < +skills[prev]))) skills[prev] = id;
				return;
			}
			seenGroups.add(meta.groupId);
			skills.push(id);
		});
		if (skillmeta[uid]) {
			skills.unshift(uid);
		} else {
			warnings.push(`unique skill ${uid} not found`);
		}
		uniqueLv = Math.min(Math.max(uniqueLv, minLv), minLv + 3);
		if (skipped > 0) warnings.push(`${skipped} skill${skipped == 1 ? ' that isn\'t' : 's that aren\'t'} in the Umalator's data ${skipped == 1 ? 'was' : 'were'} skipped`);

		const uma = {
			outfitId,
			starCount,
			speed: +rec.speed || 1,
			stamina: +rec.stamina || 1,
			power: +rec.power || 1,
			guts: +rec.guts || 1,
			wisdom: +rec.wiz || 1,
			strategy,
			distanceAptitude,
			surfaceAptitude,
			strategyAptitude,
			aptitudes,
			skills,
			uniqueLv,
			mood: 2,
			popularity: 1
		};

		const name = (chara.name && (chara.name[1] || chara.name[0])) || 'Umamusume';
		const epithet = outfit.epithet ? ' ' + outfit.epithet : '';
		const score = Number(rec.rank_score) || 0;
		const title = `${epithet.trim() ? epithet.trim() + ' ' : ''}${name} · ${uma.speed}/${uma.stamina}/${uma.power}/${uma.guts}/${uma.wisdom}`;
		return {uma, title, score, warnings};
	}

	function openDb() {
		return new Promise((resolve, reject) => {
			// must match components/HorseSaveMngr.tsx
			const req = indexedDB.open('savedUmas', 1);
			req.onupgradeneeded = () => {
				const db = req.result;
				const store = db.createObjectStore('umas', {keyPath: 'id', autoIncrement: true});
				store.createIndex('modified', 'modified', {unique: false});
				store.createIndex('recent', 'lastUsed', {unique: false});
				store.createIndex('outfitId', 'uma.outfitId', {unique: false});
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
	}

	function reqPromise(req) {
		return new Promise((resolve, reject) => {
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error);
		});
	}

	async function saveAll(converted) {
		const db = await openDb();
		try {
			const tx = db.transaction('umas', 'readwrite');
			const store = tx.objectStore('umas');
			const existing = await reqPromise(store.getAll());
			const seen = new Set(existing.map(e => e.importKey).filter(Boolean));
			const existingIds = new Map(existing.filter(e => e.importKey).map(e => [e.importKey, e.id]));
			let added = 0, duplicates = 0;
			const ids = [];
			const now = Date.now();
			converted.forEach((c, i) => {
				const importKey = 'digitan:' + JSON.stringify(c.uma);
				if (existingIds.has(importKey)) {
					++duplicates;
					const id = existingIds.get(importKey);
					if (id != null) ids.push(Promise.resolve(id));
					return;
				}
				existingIds.set(importKey, null);
				// stagger timestamps so the save manager (sorted by modified) keeps the file's order
				const t = new Date(now - i);
				ids.push(reqPromise(store.add({title: c.title, uma: c.uma, score: c.score, modified: t, lastUsed: t, importKey})));
				++added;
			});
			const idsDone = Promise.all(ids);
			await new Promise((resolve, reject) => {
				tx.oncomplete = resolve;
				tx.onerror = () => reject(tx.error);
				tx.onabort = () => reject(tx.error);
			});
			return {added, duplicates, ids: await idsDone};
		} finally {
			db.close();
		}
	}

	async function readFile(file) {
		const text = await file.text();
		let json;
		try {
			json = JSON.parse(text);
		} catch (e) {
			throw new Error('That file isn\'t valid JSON.');
		}
		const records = collectRecords(json);
		if (records.length == 0) {
			throw new Error('No veterans found. Use UmaExtractor\'s data.json or digitan.fans → Stables → Export.');
		}
		const data = await loadData();
		return records.map((rec, i) => {
			try {
				return {rec, ...convertRecord(rec, data)};
			} catch (e) {
				return {rec, error: e.message};
			}
		});
	}

	async function existingImportKeys() {
		const db = await openDb();
		try {
			const all = await reqPromise(db.transaction('umas', 'readonly').objectStore('umas').getAll());
			return new Set(all.map(e => e.importKey).filter(Boolean));
		} finally {
			db.close();
		}
	}

	const importKeyOf = (c) => 'digitan:' + JSON.stringify(c.uma);

	// non-UI entry point, kept for testing / console use: imports everything in the file
	async function importFile(file) {
		const items = await readFile(file);
		const ok = items.filter(x => !x.error);
		const {added, duplicates} = ok.length > 0 ? await saveAll(ok) : {added: 0, duplicates: 0};
		return {added, duplicates, failures: items.filter(x => x.error).map(x => x.error), warnings: []};
	}

	async function lookupPartner(partnerId) {
		const id = String(partnerId).replace(/\D/g, '');
		if (!/^\d{9}$/.test(id)) throw new Error('A Partner ID is 9 digits.');
		let res;
		try {
			res = await fetch(LOOKUP_URL.replace('{id}', encodeURIComponent(id)), {headers: {Accept: 'application/json'}});
		} catch (e) {
			throw new Error('Couldn\'t reach the lookup server. digitan.fans may not allow lookups from this site yet; ' +
				'use Add to stable → Export on digitan.fans and "Import digitan.fans stables.json" instead.');
		}
		const json = await res.json().catch(() => null);
		if (!res.ok) {
			throw new Error((json && typeof json.message == 'string' && json.message) || `Lookup failed (HTTP ${res.status}).`);
		}
		const records = collectRecords(json);
		if (records.length == 0) throw new Error('The lookup didn\'t return an uma.');
		const c = convertRecord(records[0], await loadData());
		const {ids} = await saveAll([c]);
		return {dbId: ids[0], title: c.title, warnings: c.warnings};
	}

	function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

	async function waitFor(fn, timeoutMs) {
		const end = Date.now() + timeoutMs;
		for (;;) {
			const x = fn();
			if (x) return x;
			if (Date.now() > end) return null;
			await sleep(50);
		}
	}

	// open this panel's Save & load, select the saved uma and press Load, as if the user did it
	async function loadSavedIntoPanel(saveLoadButton, dbId) {
		if (!saveLoadButton || !saveLoadButton.isConnected) return false;
		saveLoadButton.click();
		const row = await waitFor(() => document.querySelector(`.horseSaveMngr .savedHorseTable tbody tr[data-id="${dbId}"]`), 5000);
		if (!row) return false;
		(row.querySelector('td:nth-child(3)') || row).click();
		await waitFor(() => row.classList.contains('selected'), 2000);
		await sleep(100);
		const load = Array.from(document.querySelectorAll('.horseSaveMngr > :last-child button')).find(b => b.textContent.trim() == 'Load');
		if (!load) return false;
		load.click();
		return true;
	}

	function openPartnerDialog(saveLoadButton) {
		const overlay = document.createElement('div');
		overlay.className = 'digitanPartnerOverlay';
		overlay.innerHTML = `
<form class="digitanPartnerDialog">
	<h3>Load a veteran by Partner ID</h3>
	<p>Paste the 9-digit Partner ID from the game. Lookups can take up to a minute.</p>
	<input type="text" inputmode="numeric" autocomplete="off" placeholder="123456789" maxlength="11" />
	<div class="digitanPartnerStatus"></div>
	<div class="digitanPartnerButtons">
		<button type="button" class="stdBtn btnType2">Cancel</button>
		<button type="submit" class="stdBtn btnType1">Load</button>
	</div>
</form>`;
		const form = overlay.querySelector('form');
		const input = overlay.querySelector('input');
		const status = overlay.querySelector('.digitanPartnerStatus');
		const [cancel, submit] = overlay.querySelectorAll('button');
		let busy = false;
		const close = () => overlay.remove();
		cancel.onclick = close;
		overlay.addEventListener('click', e => { if (e.target == overlay && !busy) close(); });
		overlay.addEventListener('keydown', e => { if (e.key == 'Escape' && !busy) close(); e.stopPropagation(); });
		form.onsubmit = async (e) => {
			e.preventDefault();
			if (busy) return;
			busy = true;
			submit.disabled = input.disabled = true;
			status.classList.remove('error');
			status.textContent = 'Looking up…';
			try {
				const r = await lookupPartner(input.value);
				close();
				const loaded = await loadSavedIntoPanel(saveLoadButton, r.dbId);
				toast([`${loaded ? 'Loaded' : 'Saved'} ${r.title}.`, ...(loaded ? [] : ['Find it in Save & load.']), ...r.warnings,
					'It\'s also in Save & load now. Running style and aptitudes are a best guess. Check them for this track.'], false);
			} catch (err) {
				status.classList.add('error');
				status.textContent = String(err.message || err);
				busy = false;
				submit.disabled = input.disabled = false;
				input.focus();
			}
		};
		document.body.appendChild(overlay);
		input.focus();
	}

	function toast(lines, isError) {
		const el = document.createElement('div');
		el.className = 'digitanImportToast' + (isError ? ' error' : '');
		lines.forEach(l => {
			const p = document.createElement('div');
			p.textContent = l;
			el.appendChild(p);
		});
		const close = document.createElement('button');
		close.textContent = '×';
		close.onclick = () => el.remove();
		el.appendChild(close);
		document.body.appendChild(el);
		setTimeout(() => el.remove(), isError ? 20000 : 10000);
	}

	let iconsPromise = null;
	function loadIcons() {
		if (iconsPromise == null) iconsPromise = fetch(dataUrl('../icons.json')).then(r => r.json()).catch(() => ({}));
		return iconsPromise;
	}

	const esc = (x) => String(x).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]);

	// copied from components/scorecalc.ts (RankThresholds); the rank icon index is the first threshold above the score
	const RANK_THRESHOLDS = [300, 600, 900, 1300, 1800, 2300, 2900, 3500, 4900, 6500, 8200, 10000, 12100, 14500, 15900, 17500, 19200, 19600, 20000, 20400, 20800, 21200, 21600, 22100, 22500, 23000, 23400, 23900, 24300, 24800, 25300, 25800, 26300, 26800, 27300, 27800, 28300, 28800, 29400, 29900, 30400, 31000, 31500, 32100, 32700, 33200, 33800, 34400, 35000, 35600, 36200, 36800, 37500, 38100, 38700, 39400, 40000, 40700, 41300, 42000, 42700, 43400, 44000, 44700, 45400, 46200, 46900, 47600, 48300, 49000, 49800, 50500, 51300, 52000, 52800, 53600, 54400, 55200, 55900, 56700, 57500, 58400, 59200, 60000, 60800, 61700, 62500, 63400, 64200, 65100, 66400, 67700, 69000, 70300, 71600, 72900, 74400, 76000, 76600, 77200, 77800, 78500, 79100, 79700, 80400, 81000, 81700, 82300, 83000, 83600, 84300, 84900, 85600, 86200, 86700, 87300, 87900, 88500, 89100, 89700, 90300, 90900, 91400, 92000, 92600, 93200, 93800, 94400, 95000, 95600, 96300, 96900, 97500, 98000, 98500, 99000, 99600, 100100, 100600, 101100, 101700, 102200, 102700, 103200, 103800, 104300, 104800, 105400, 105900, 106400, 106900, 107500, 108000, 108500, 109100, 109600, 110100, 110700, 111200, 111800, 112300, 112800, 113400, 113900, 114400, 115000, 115500, 116100, 116600, 117100, 117700, 118200, 118800, 119300, 119900, 120400, 121000, 121500, 122000, 122600, 123100, 123700, 124200, 124800, 125300, 125900, 126400, 127000, 127500, 128100, 128700, 129200, 129800, 130300, 130900, 131400, 132000, 132500, 133100, 133700, 134200, 134800, 135300, 135900, 136500, 137000, 137600, 138100, 138700, 139300, 139800, 140400, 141000, 141500, 142100, 142700, 143200, 143800, 144400, 144900, 145500, 146100, 146600, 147200, 147800, 148400, 148900, 149500, 150100, 150700, 151200, 151800, 152400, 153000, 153500, 154100, 154700, 155300, 155900, 156400, 157000, 157600, 158200, 158800, 159300, 159900, 160500, 161100, 161700, 162300, 162900, 163400, 164000, 164600, 165200, 165800, 166400, 167000, 167600, 168200, 168700, 169300, 169900, 170500, 171100, 171700, 172300, 172900, 173500, 174100, 174700, 175300, 175900, 176500, 177100, 177700, 178300, 178900, 179500, 180100, 180700, 181300, 181900, 182500, 183100, 183700, 184300, 184900, 185500, 186200, 186800, 187400, 188000, 188600, 189200, 189800, 190400];
	function rankIcon(score) {
		let idx = RANK_THRESHOLDS.findIndex(x => x > score);
		if (idx == -1) idx = RANK_THRESHOLDS.length;
		return `/uma-tools/icons/rank/utx_txt_rank_${String(idx).padStart(2, '0')}.png`;
	}

	const STRATEGY_NAMES = {Nige: 'Front', Senkou: 'Pace', Sasi: 'Late', Oikomi: 'End'};

	async function openPicker(items, saveLoadButton) {
		const [icons, known] = await Promise.all([loadIcons(), existingImportKeys()]);
		const rows = items.map((it, i) => ({
			...it, i,
			saved: !it.error && known.has(importKeyOf(it)),
			name: it.error ? `Unknown uma (card ${it.rec.card_id})` : it.title.split(' · ')[0],
			search: (it.error ? String(it.rec.card_id) : it.title.split(' · ')[0]).toLowerCase(),
			date: String(it.rec.create_time || it.rec.register_time || '')
		}));
		const selected = new Set();

		const overlay = document.createElement('div');
		overlay.className = 'digitanPartnerOverlay';
		overlay.innerHTML = `
<div class="digitanPicker">
	<h3>Choose veterans to save</h3>
	<div class="digitanPickerTools">
		<input type="search" placeholder="Filter by name…" />
		<select>
			<option value="score">Sort: rating</option>
			<option value="speed">Sort: speed</option>
			<option value="stamina">Sort: stamina</option>
			<option value="name">Sort: name</option>
			<option value="file">Sort: file order</option>
		</select>
		<button type="button" class="stdBtn btnType2 selAll">Select shown</button>
		<button type="button" class="stdBtn btnType2 selNone">Clear</button>
	</div>
	<div class="digitanPickerList"><table><thead><tr><th></th><th>Uma</th><th>Rating</th><th>Spd</th><th>Sta</th><th>Pow</th><th>Gut</th><th>Wit</th><th>Style</th><th>Skills</th></tr></thead><tbody></tbody></table></div>
	<div class="digitanPickerFooter">
		<span class="digitanPickerCount"></span>
		<button type="button" class="stdBtn btnType2 cancel">Cancel</button>
		<button type="button" class="stdBtn btnType1 save">Save selected</button>
	</div>
</div>`;
		const $ = (q) => overlay.querySelector(q);
		const tbody = $('tbody'), filter = $('input[type=search]'), sort = $('select'), count = $('.digitanPickerCount'), save = $('.save');
		const close = () => overlay.remove();

		function shown() {
			const q = filter.value.trim().toLowerCase();
			const list = rows.filter(r => !q || r.search.includes(q));
			const k = sort.value;
			const val = (r, f) => r.error ? -1 : f(r);
			if (k == 'score') list.sort((a, b) => val(b, r => r.score) - val(a, r => r.score));
			else if (k == 'speed') list.sort((a, b) => val(b, r => r.uma.speed) - val(a, r => r.uma.speed));
			else if (k == 'stamina') list.sort((a, b) => val(b, r => r.uma.stamina) - val(a, r => r.uma.stamina));
			else if (k == 'name') list.sort((a, b) => a.search.localeCompare(b.search));
			return list;
		}

		function render() {
			tbody.textContent = '';
			shown().forEach(r => {
				const tr = document.createElement('tr');
				tr.dataset.i = r.i;
				if (r.error || r.saved) tr.className = 'disabled';
				else if (selected.has(r.i)) tr.className = 'selected';
				const icon = !r.error && icons[r.uma.outfitId] ? `<img src="/uma-tools/icons/chara/${icons[r.uma.outfitId][1]}.png" width="28" height="28" loading="lazy" />` : '';
				const cells = r.error
					? [`<input type="checkbox" disabled />`, `<span title="${esc(r.error)}">${esc(r.name)}</span>`, '', '', '', '', '', '', '', '']
					: [`<input type="checkbox" ${r.saved || selected.has(r.i) ? 'checked' : ''} ${r.saved ? 'disabled' : ''} />`,
					   `<div class="digitanPickerName">${icon}<span>${esc(r.name)}${r.saved ? ' <em>(saved)</em>' : ''}</span></div>`,
					   `<div class="digitanPickerRank"><img src="${rankIcon(r.score)}" width="26" height="26" loading="lazy" /><span>${r.score}</span></div>`, r.uma.speed, r.uma.stamina, r.uma.power, r.uma.guts, r.uma.wisdom,
					   `${STRATEGY_NAMES[r.uma.strategy] || r.uma.strategy} ${r.uma.strategyAptitude}`, r.uma.skills.length];
				tr.innerHTML = cells.map(c => `<td>${c}</td>`).join('');
				tbody.appendChild(tr);
			});
			const n = selected.size;
			count.textContent = `${n} selected · ${rows.length} in file`;
			save.disabled = n == 0;
			save.textContent = n > 0 ? `Save ${n} selected` : 'Save selected';
		}

		tbody.addEventListener('click', e => {
			const tr = e.target.closest('tr');
			if (!tr || tr.classList.contains('disabled')) return;
			const i = +tr.dataset.i;
			if (selected.has(i)) selected.delete(i); else selected.add(i);
			render();
		});
		filter.addEventListener('input', render);
		sort.addEventListener('change', render);
		$('.selAll').onclick = () => { shown().forEach(r => { if (!r.error && !r.saved) selected.add(r.i); }); render(); };
		$('.selNone').onclick = () => { selected.clear(); render(); };
		$('.cancel').onclick = close;
		overlay.addEventListener('click', e => { if (e.target == overlay) close(); });
		overlay.addEventListener('keydown', e => { if (e.key == 'Escape') close(); e.stopPropagation(); });
		save.onclick = async () => {
			const chosen = rows.filter(r => selected.has(r.i));
			// keep the order they're shown in, so Save & load lists them the same way
			const order = shown().map(r => r.i);
			chosen.sort((a, b) => order.indexOf(a.i) - order.indexOf(b.i));
			save.disabled = true;
			try {
				const {added, duplicates} = await saveAll(chosen);
				close();
				const lines = [`Saved ${added} veteran${added == 1 ? '' : 's'} to Save & load.`];
				if (duplicates > 0) lines.push(`${duplicates} were already saved.`);
				lines.push('Running style and aptitudes are a best guess. Check them for your track after loading.');
				toast(lines, false);
				if (added > 0 && saveLoadButton && saveLoadButton.isConnected) saveLoadButton.click();
			} catch (err) {
				save.disabled = false;
				toast([String(err.message || err)], true);
			}
		};

		render();
		document.body.appendChild(overlay);
		filter.focus();
	}

	function pickAndImport(saveLoadButton) {
		const input = document.createElement('input');
		input.type = 'file';
		input.accept = '.json,application/json';
		input.onchange = async () => {
			const file = input.files && input.files[0];
			if (!file) return;
			try {
				await openPicker(await readFile(file), saveLoadButton);
			} catch (e) {
				toast([String(e.message || e)], true);
			}
		};
		input.click();
	}

	function decorateMenus() {
		document.querySelectorAll('.horseTopButtonsRow .splitBtn').forEach(split => {
			const menu = split.querySelector('ul[aria-role="menu"]');
			if (!menu || menu.querySelector('.digitanImportItem')) return;
			const li = document.createElement('li');
			li.className = 'digitanImportItem';
			const btn = document.createElement('button');
			btn.textContent = 'Import veterans from file…';
			btn.onclick = (e) => {
				e.preventDefault();
				e.stopPropagation();
				if (document.activeElement) document.activeElement.blur();
				pickAndImport(split.querySelector(':scope > button'));
			};
			li.appendChild(btn);
			const li2 = document.createElement('li');
			li2.className = 'digitanImportItem';
			const btn2 = document.createElement('button');
			btn2.textContent = 'Load from Partner ID';
			btn2.onclick = (e) => {
				e.preventDefault();
				e.stopPropagation();
				if (document.activeElement) document.activeElement.blur();
				openPartnerDialog(split.querySelector(':scope > button'));
			};
			li2.appendChild(btn2);
			menu.appendChild(li2);
			menu.appendChild(li);
		});
	}

	const style = document.createElement('style');
	style.textContent = `
.digitanImportToast { position: fixed; right: 16px; bottom: 16px; z-index: 10000; max-width: 420px; padding: 12px 32px 12px 14px;
	background: #fff; color: #794016; border: 2px solid rgb(181,174,187); border-radius: 8px; box-shadow: 0 4px 16px rgba(0,0,0,.2);
	font-size: 14px; line-height: 1.4; }
.digitanImportToast.error { border-color: #d33; }
.digitanImportToast > div + div { margin-top: 4px; font-size: 12px; }
.digitanImportToast > button { position: absolute; top: 4px; right: 6px; border: none; background: none; font-size: 18px; cursor: pointer; color: inherit; }
.digitanPartnerOverlay { position: fixed; inset: 0; z-index: 9999; background: rgba(0,0,0,.35); display: flex; align-items: center; justify-content: center; }
.digitanPartnerDialog { background: #fff; color: #794016; border: 2px solid rgb(181,174,187); border-radius: 10px; padding: 18px 22px; width: min(420px, 90vw);
	box-shadow: 0 6px 24px rgba(0,0,0,.25); font-size: 14px; }
.digitanPartnerDialog h3 { margin: 0 0 6px 0; font-size: 18px; }
.digitanPartnerDialog p { margin: 0 0 10px 0; }
.digitanPartnerDialog input { width: 100%; box-sizing: border-box; font-size: 20px; letter-spacing: 2px; padding: 6px 10px; border: 2px solid rgb(181,174,187); border-radius: 6px; }
.digitanPartnerStatus { min-height: 1.4em; margin: 8px 0; font-size: 13px; }
.digitanPartnerStatus.error { color: #c22; }
.digitanPartnerButtons { display: flex; gap: 12px; justify-content: flex-end; }
.digitanPartnerButtons > button { min-width: 100px; }
.digitanPicker { background: #fff; color: #794016; border: 2px solid rgb(181,174,187); border-radius: 10px; padding: 16px 20px;
	width: min(980px, 94vw); height: min(760px, 90vh); display: flex; flex-direction: column; gap: 10px; box-shadow: 0 6px 24px rgba(0,0,0,.25); font-size: 14px; }
.digitanPicker h3 { margin: 0; font-size: 18px; }
.digitanPickerTools { display: flex; gap: 8px; align-items: center; }
.digitanPickerTools input { flex: 1; font-size: 15px; padding: 5px 8px; border: 2px solid rgb(181,174,187); border-radius: 6px; }
.digitanPickerTools select { font-size: 14px; padding: 4px; }
.digitanPickerList { flex: 1; overflow: auto; border: 2px solid rgb(181,174,187); border-radius: 6px; }
.digitanPickerList table { border-collapse: collapse; width: 100%; font-weight: bold; text-align: center; }
.digitanPickerList th { position: sticky; top: 0; background: linear-gradient(#fff,#e4e0e9); padding: 4px; z-index: 1; }
.digitanPickerList td { padding: 3px 6px; border-top: 1px solid #eee; }
.digitanPickerList tbody tr { cursor: pointer; }
.digitanPickerList tbody tr:hover { background: #f6f1fa; }
.digitanPickerList tbody tr.selected { background: #e5f7c9; }
.digitanPickerList tbody tr.disabled { cursor: default; opacity: .5; }
.digitanPickerList td:nth-child(2) { text-align: left; }
.digitanPickerName { display: flex; align-items: center; gap: 6px; }
.digitanPickerRank { display: flex; align-items: center; justify-content: center; gap: 4px; }
.digitanPickerFooter { display: flex; gap: 12px; align-items: center; justify-content: flex-end; }
.digitanPickerCount { margin-right: auto; }
.digitanPickerFooter > button { min-width: 110px; }
`;
	document.head.appendChild(style);

	new MutationObserver(decorateMenus).observe(document.body, {childList: true, subtree: true});
	decorateMenus();

	// exposed for testing and for use from the console
	window.digitanImport = {collectRecords, convertRecord, loadData, importFile, lookupPartner};
})();
