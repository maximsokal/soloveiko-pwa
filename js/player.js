import {t as tr} from './locale.js';
import { sampleAt } from './sync.js';

export class Player {
  constructor() {
    this.url = null;
    this.chapterFiles = null;
    this.segmentIndex = -1;
    this.segmentToken = 0;
    this.sequence = 0;
    this.pendingPlay = null;
    this.missedAt = null;
    // Куди прямуємо, поки аудіо ще не знає своєї позиції (глава вантажиться).
    this.target = null;
    this._seekMetadata = null;
    this.chapters = [];
    this._sleepTimer = null;
    this._sleepInterval = null;
    this._listeners = new Map();
    this.generation = 0;
    this.playbackRate = 1;
    this.audio = this._createAudio();
  }

  _createAudio() {
    const audio = new Audio();
    const generation = this.generation;
    audio.preload = 'metadata';
    audio.defaultPlaybackRate = this.playbackRate;
    audio.playbackRate = this.playbackRate;
    const active = () => this.audio === audio && this.generation === generation;
    audio.addEventListener('timeupdate', () => { if (active()) this._emit('time'); });
    audio.addEventListener('play', () => { if (active()) this._emit('state'); });
    audio.addEventListener('pause', () => { if (active()) this._emit('state'); });
    audio.addEventListener('ended', () => { if (active()) this._onEnded(); });
    audio.addEventListener('loadedmetadata', () => { if (active()) this._emit('loaded'); });
    for (const event of ['seeking', 'seeked', 'loadedmetadata', 'play', 'pause', 'ratechange', 'ended']) {
      audio.addEventListener(event, () => { if (active()) this._emit('position'); });
    }
    audio.addEventListener('error', () => {
      if (active()) this._emit('error', { error: audio.error });
    });
    return audio;
  }

  on(type, handler) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(handler);
    return () => this._listeners.get(type).delete(handler);
  }

  _emit(type, detail) {
    for (const handler of this._listeners.get(type) || []) handler(detail);
  }

  load(file, chapters) {
    this.unload();
    this.chapters = chapters || [];
    this.chapterFiles = null;
    this.audio = this._createAudio();
    this.url = URL.createObjectURL(file);
    this.mediaFile = file;
    this.audio.src = this.url;
    this.audio.load();
    return this.generation;
  }

  loadChapters(files, chapters) {
    if (!Array.isArray(files) || !files.length || files.length !== chapters?.length) {
      throw new Error(tr('Аудіофайли глав не відповідають списку глав'));
    }
    this.unload();
    this.chapters = chapters;
    this.chapterFiles = files;
    this.segmentIndex = -1;
    this.audio = this._createAudio();
    this._activateChapter(0, 0, false);
    return this.generation;
  }

  _activateChapter(index, localTime, autoplay, cue = null) {
    const file = this.chapterFiles?.[index];
    if (!file) return;
    this.segmentToken++;
    this._seekMetadata?.abort();
    const audio = this.audio;
    audio.pause();
    if (this.url) URL.revokeObjectURL(this.url);
    const mediaFile = file.type === 'audio/mpeg' ? file : file.slice(0, file.size, 'audio/mpeg');
    this.url = URL.createObjectURL(mediaFile);
    this.segmentIndex = index;
    audio.src = this.url;
    audio.load();
    const limit = this.chapters[index].endSec - this.chapters[index].startSec;
    this._request(cue ? localTime : Math.min(Math.max(0, localTime), Math.max(0, limit - 0.05)), autoplay, cue);
  }

  _request(target, autoplay, cue) {
    this._seekMetadata?.abort();
    this._seekMetadata = new AbortController();
    const { signal } = this._seekMetadata;
    const sequence = ++this.sequence;
    const { audio, generation, segmentToken } = this;
    const current = () => sequence === this.sequence && generation === this.generation
      && segmentToken === this.segmentToken && audio === this.audio;
    this.pendingPlay = autoplay;
    this.target = target;
    this.missedAt = null;
    this.positionPending = true;
    this._emit('position');
    const finish = () => {
      if (!current() || audio.seeking) return;
      this.positionPending = false;
      if (cue) {
        const resume = this.pendingPlay;
        this.pendingPlay = null;
        const time = audio.currentTime;
        const sample = sampleAt(time, cue.origin);
        const landed = time >= cue.origin && time < Math.min(audio.duration, cue.end)
          && (cue.bookmark ? Math.abs(time - target) <= 0.05
            : sample >= cue.start_sample && sample < cue.end_sample);
        if (!landed) {
          this.missedAt = time;
          this._emit('miss');
        } else if (resume && current()) audio.play().catch(error => {
          if (current()) this._emit('error', { error });
        });
      }
      this._emit('position');
    };
    const apply = () => {
      if (!current()) return;
      const resume = !cue && this.pendingPlay;
      if (!cue) this.pendingPlay = null;
      this.target = null;
      if (cue && !(Number.isFinite(audio.duration) && target < audio.duration && target < cue.end)) {
        this.pendingPlay = null;
        this.positionPending = false;
        this.missedAt = audio.currentTime;
        this._emit('miss');
        this._emit('position');
      } else {
        if (audio.currentTime !== target) audio.currentTime = target;
        if (audio.seeking) audio.addEventListener('seeked', finish, { signal, once: true });
        else finish();
      }
      if (resume && current()) audio.play().catch(error => {
        if (current()) this._emit('error', { error });
      });
    };
    if (audio.readyState >= 1) apply();
    else audio.addEventListener('loadedmetadata', apply, { once: true, signal });
  }

  _onEnded() {
    if (!this.chapterFiles) {
      this._emit('ended');
      return;
    }
    const next = this.segmentIndex + 1;
    if (next < this.chapterFiles.length) this._activateChapter(next, 0, true);
    else this._emit('ended');
  }

  unload() {
    this.mediaFile = null;
    this.generation += 1;
    this.segmentToken += 1;
    this.sequence++;
    this.pendingPlay = null;
    this.target = null;
    this.positionPending = false;
    this.missedAt = null;
    this._seekMetadata?.abort();
    this.cancelSleepTimer();
    this.audio.pause();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.chapterFiles = null;
    this.chapters = [];
    this.segmentIndex = -1;
    this.audio.removeAttribute('src');
    this.audio.load();
  }

  play() {
    if (this.pendingPlay !== null) {
      this.pendingPlay = true;
      return Promise.resolve();
    }
    return this.audio.play();
  }

  pause() {
    if (this.pendingPlay !== null) this.pendingPlay = false;
    this.audio.pause();
  }

  _move(index, target, cue = null) {
    if (this.chapterFiles && index !== this.segmentIndex) {
      this._activateChapter(index, target, this.pendingPlay ?? !this.audio.paused, cue);
    } else {
      const resume = this.pendingPlay ?? (!!cue && !this.audio.paused);
      if (cue) this.audio.pause();
      this._request(target, resume, cue);
    }
  }

  seekBookmark(index, local) {
    const chapter = this.chapters[index];
    if (!chapter || !Number.isFinite(local) || local < 0) return;
    const origin = this.chapterFiles ? 0 : chapter.startSec;
    const end = this.chapterFiles ? Infinity : chapter.endSec;
    const target = origin + local;
    if (target >= end) return this._emit('miss');
    this._move(index, target, { bookmark:true, origin, end });
  }

  seekCue(index, cue, group) {
    const { start_sample: start, end_sample: end } = cue;
    if (!this.chapters[index] || !(0 <= start && start < end && end <= group.samples)) return;
    const origin = this.chapterFiles ? 0 : group.origin;
    // Add on the integer sample grid where possible. Adding two rounded
    // seconds can otherwise truncate a whole microsecond in Chromium.
    const base = origin * 24000;
    const target = Number.isSafeInteger(base) ? (base + start) / 24000 : origin + start / 24000;
    this._move(index, target, { ...cue, origin, end: group.end ?? Infinity });
  }

  seekTo(timeSec) {
    const duration = this.duration;
    const position = Math.min(Math.max(0, timeSec), duration ? duration - 0.1 : timeSec);
    if (!this.chapterFiles) return this._move(-1, position);
    const index = this.chapterIndexAt(position);
    if (index >= 0) this._move(index, Math.max(0, position - this.chapters[index].startSec));
  }

  seekBy(deltaSec) { this.seekTo(this.currentTime + deltaSec); }

  setRate(rate) {
    const next = Number(rate) || 1;
    this.audio.playbackRate = next;
    this.audio.defaultPlaybackRate = next;
    this.playbackRate = next;
  }

  get knowsPosition() { return this.audio.readyState >= 1 || this.target !== null; }
  get currentTime() {
    // A pending seek wins: its position event precedes the new media time.
    const local = this.target ?? (this.audio.currentTime || 0);
    if (this.chapterFiles && this.segmentIndex >= 0) {
      const chapter = this.chapters[this.segmentIndex];
      return Math.min(chapter.startSec + local, chapter.endSec);
    }
    return local;
  }
  get duration() {
    if (this.chapterFiles && this.chapters.length) return this.chapters[this.chapters.length - 1].endSec;
    return Number.isFinite(this.audio.duration) ? this.audio.duration : 0;
  }
  get paused() { return this.audio.paused; }
  get rate() { return this.audio.playbackRate; }

  chapterIndexAt(timeSec) {
    if (!this.chapters.length) return -1;
    let index = 0;
    for (let i = 0; i < this.chapters.length; i += 1) {
      if (this.chapters[i].startSec <= timeSec) index = i;
      else break;
    }
    return index;
  }

  startSleepTimer(minutes, onExpire) {
    this.cancelSleepTimer();
    if (!minutes) return;
    const expiresAt = Date.now() + minutes * 60000;
    this._sleepTimer = setTimeout(() => {
      this.pause();
      this.cancelSleepTimer();
      if (onExpire) onExpire();
    }, minutes * 60000);
    this._sleepInterval = setInterval(() => {
      this._emit('sleep', { remainingSec: Math.max(0, Math.round((expiresAt - Date.now()) / 1000)) });
    }, 1000);
    this._emit('sleep', { remainingSec: minutes * 60 });
  }

  cancelSleepTimer() {
    if (this._sleepTimer) clearTimeout(this._sleepTimer);
    if (this._sleepInterval) clearInterval(this._sleepInterval);
    this._sleepTimer = null;
    this._sleepInterval = null;
  }
}
