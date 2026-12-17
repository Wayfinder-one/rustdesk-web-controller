import {
  FileEntry,
  FileTransferDigest,
  FileTransferSendConfirmRequest,
  Message,
} from './message';
import { decompressZstd } from './zstd';
import {
  DownloadJob,
  LocalFile,
  SessionEventSink,
  TransferRequest,
  WritableWriter,
} from './types';

const FILE = 4;
const DIR = 0;
const BLOCK_SIZE = 128 * 1024;

export interface UploadSource {
  files: LocalFile[];
  isDirectory: boolean;
  emptyDirs?: string[];
}

export interface DownloadSink {
  open(job: DownloadJob): Promise<WritableWriter>;
  abortJob?(jobId: number): Promise<void>;
  prepareDownload?(jobId: number): Promise<void>;
  stat?(job: DownloadJob): Promise<{ size: number; lastModified: number } | undefined>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function jobStopped(job: { status: string }): boolean {
  return job.status === 'cancelled' || job.status === 'error';
}

export interface FileTransferDeps {
  send(message: Message): Promise<void> | void;
  events: SessionEventSink;
  sink?: DownloadSink;
  resolveUpload?: (request: TransferRequest) => Promise<UploadSource>;
  now?: () => number;
}

type Direction = 'upload' | 'download';
type JobStatus = 'pending' | 'active' | 'done' | 'error' | 'cancelled';

type UploadDecision =
  | { kind: 'proceed' }
  | { kind: 'skip' }
  | { kind: 'confirm'; digest: FileTransferDigest };

interface TransferJobState {
  id: number;
  direction: Direction;
  path: string;
  to: string;
  fileNum: number;
  includeHidden: boolean;
  status: JobStatus;
  files: FileEntry[];
  total: number;
  finished: number;
  currentFile: number;
  strategy?: boolean;
  overrideResolvers: Map<number, (overwrite: boolean) => void>;
  uploadWaiters: Map<number, (decision: UploadDecision) => void>;
  localFiles?: LocalFile[];
  writers: Map<number, WritableWriter>;
  writerPromises: Map<number, Promise<WritableWriter | null>>;
  blocks: Array<{
    fileNum: number;
    data: Uint8Array;
    compressed: boolean;
  }>;
  writing: boolean;
  writeDrain?: Promise<void>;
  lastProgressAt: number;
  lastProgressBytes: number;
  uploadTask?: Promise<void>;
}

function validateId(id: number): void {
  if (!Number.isInteger(id) || id < 0) throw new RangeError('invalid job id');
}

function validateFileNum(fileNum: number): void {
  if (!Number.isInteger(fileNum) || fileNum < 0) {
    throw new RangeError('invalid file number');
  }
}

function validatePath(path: string, label = 'path'): void {
  if (typeof path !== 'string' || path.length === 0) {
    throw new RangeError(`invalid ${label}`);
  }
  if (path.includes('\0')) throw new RangeError('invalid path');
}

function validateNewName(name: string): void {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name === '.' ||
    name === '..' ||
    /[\\/\0]/.test(name)
  ) {
    throw new RangeError('invalid file name');
  }
}

function entriesToJson(entries: FileEntry[]): Array<Record<string, unknown>> {
  return entries.map((entry) => ({
    entry_type: entry.entry_type,
    name: entry.name,
    size: entry.size,
    modified_time: entry.modified_time,
  }));
}

export class FileTransferSession {
  private jobs = new Map<number, TransferJobState>();
  private cancelledIds = new Set<number>();
  private ackedUploadDone = new Set<number>();
  private closed = false;
  private now: () => number;

  constructor(private deps: FileTransferDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  get isActive(): boolean {
    return !this.closed;
  }

  readRemoteDir(path: string, includeHidden: boolean): void {
    validatePath(path);
    this.send({
      file_action: { read_dir: { path, include_hidden: !!includeHidden } },
    });
  }

  readRemoteEmptyDirsRecursive(path: string, includeHidden: boolean): void {
    validatePath(path);
    this.send({
      file_action: { read_empty_dirs: { path, include_hidden: !!includeHidden } },
    });
  }

  createDir(id: number, path: string): void {
    validateId(id);
    validatePath(path);
    this.send({ file_action: { create: { id, path } } });
  }

  removeFile(id: number, path: string, fileNum: number): void {
    validateId(id);
    validateFileNum(fileNum);
    validatePath(path);
    this.send({ file_action: { remove_file: { id, path, file_num: fileNum } } });
  }

  renameFile(id: number, path: string, newName: string): void {
    validateId(id);
    validatePath(path);
    validateNewName(newName);
    this.send({ file_action: { rename: { id, path, new_name: newName } } });
  }

  readDirToRemoveRecursive(id: number, path: string, includeHidden: boolean): void {
    validateId(id);
    validatePath(path);
    this.send({
      file_action: {
        all_files: { id, path, include_hidden: !!includeHidden },
      },
    });
  }

  removeAllEmptyDirs(id: number, path: string): void {
    validateId(id);
    validatePath(path);
    this.send({
      file_action: { remove_dir: { id, path, recursive: true } },
    });
  }

  async confirmOverrideFile(
    id: number,
    fileNum: number,
    needOverride: boolean,
    remember: boolean,
    isUpload: boolean
  ): Promise<void> {
    validateId(id);
    validateFileNum(fileNum);
    const job = this.jobs.get(id);
    if (job) {
      if (remember) job.strategy = needOverride;
      const resolver = job.overrideResolvers.get(fileNum);
      if (resolver) {
        job.overrideResolvers.delete(fileNum);
        resolver(needOverride);
        return;
      }
    }
    if (isUpload && job && job.direction === 'upload') {
      await this.sendConfirm(id, fileNum, needOverride);
    }
  }

  async sendFiles(request: TransferRequest): Promise<void> {
    validateId(request.id);
    const id = request.id;
    if (!Number.isInteger(request.fileNum ?? 0) || (request.fileNum ?? 0) < 0) {
      throw new RangeError('invalid file number');
    }
    if (this.closed) throw new Error('File transfer session is closed');
    this.cancelledIds.delete(id);
    this.ackedUploadDone.delete(id);
    const isDownload = request.isRemote === true;
    if (isDownload) {
      validatePath(request.path ?? '', 'remote path');
      // The destination directory must be chosen from the click that started
      // the download, before a network round trip can consume the browser's
      // transient user activation. Batched jobs reuse one pending picker.
      if (this.deps.sink?.prepareDownload) {
        try {
          await this.deps.sink.prepareDownload(id);
        } catch (error) {
          this.emit('job_error', {
            id: String(id),
            file_num: String(request.fileNum ?? 0),
            err: errorMessage(error),
          });
          return;
        }
      }
      const job: TransferJobState = this.createJob({
        id,
        direction: 'download',
        path: request.path ?? '',
        to: request.to ?? '',
        fileNum: request.fileNum ?? 0,
        includeHidden: !!request.includeHidden,
      });
      this.jobs.set(id, job);
      await this.send({
        file_action: {
          send: {
            id,
            path: request.path ?? '',
            include_hidden: !!request.includeHidden,
            file_num: request.fileNum ?? 0,
            file_type: 0,
          },
        },
      });
      return;
    }
    if (!this.deps.resolveUpload) {
      throw new Error('No local files selected for upload');
    }
    const source = await this.deps.resolveUpload(request);
    const directoryUpload = source.isDirectory === true;
    if ((!source.files || source.files.length === 0) && !directoryUpload) {
      throw new Error('No local files selected for upload');
    }
    if (directoryUpload) this.emitUploadEmptyDirs(request, source);
    const files: FileEntry[] = source.isDirectory
      ? source.files.map((file) => ({
          entry_type: FILE,
          name: file.relativePath,
          is_hidden: false,
          size: file.size,
          modified_time: file.modifiedTime ?? 0,
        }))
      : [
          {
            entry_type: FILE,
            name: '',
            is_hidden: false,
            size: source.files[0].size,
            modified_time: source.files[0].modifiedTime ?? 0,
          },
        ];
    const job = this.createJob({
      id,
      direction: 'upload',
      path: request.path ?? source.files[0]?.name ?? '',
      to: request.to ?? '',
      fileNum: request.fileNum ?? 0,
      includeHidden: !!request.includeHidden,
    });
    job.files = files;
    job.localFiles = source.files;
    job.total = files.reduce((sum, file) => sum + file.size, 0);
    job.status = 'active';
    this.jobs.set(id, job);
    await this.send({
      file_action: {
        receive: {
          id,
          path: request.to ?? '',
          files,
          file_num: request.fileNum ?? 0,
          total_size: job.total,
        },
      },
    });
    job.uploadTask = this.runUpload(job);
    // The actual transfer continues in the background; callers observe it via
    // job_* events and should not block the UI command queue on it.
  }

  async cancelJob(id: number): Promise<void> {
    validateId(id);
    const job = this.jobs.get(id);
    const alreadyCancelled = this.cancelledIds.has(id);
    if (job) job.status = 'cancelled';
    if (!alreadyCancelled) {
      this.cancelledIds.add(id);
      await this.send({ file_action: { cancel: { id } } });
    }
    if (job) {
      for (const resolver of job.uploadWaiters.values()) {
        resolver({ kind: 'skip' });
      }
      job.uploadWaiters.clear();
      for (const resolver of job.overrideResolvers.values()) resolver(false);
      job.overrideResolvers.clear();
      await this.abortJobWriters(job);
      this.jobs.delete(id);
    }
    if (this.deps.sink?.abortJob) await this.deps.sink.abortJob(id);
  }

  handleMessage(message: Message): void {
    const response = message.file_response;
    if (response) {
      if (response.dir) {
        const directory = response.dir;
        const job = this.jobs.get(directory.id);
        if (job && job.direction === 'download') {
          job.files = directory.entries.slice();
          job.total = job.files.reduce((sum, entry) => sum + entry.size, 0);
          job.path = directory.path || job.path;
        }
        this.emit('file_dir', {
          is_local: 'false',
          value: JSON.stringify({
            id: directory.id,
            path: directory.path,
            entries: entriesToJson(directory.entries),
          }),
        });
        return;
      }
      if (response.empty_dirs) {
        const res = response.empty_dirs;
        this.emit('empty_dirs', {
          is_local: 'false',
          value: JSON.stringify({
            path: res.path,
            empty_dirs: res.empty_dirs.map((dir) => ({
              id: dir.id,
              path: dir.path,
              entries: entriesToJson(dir.entries),
            })),
          }),
        });
        return;
      }
      if (response.error) {
        const error = response.error;
        const job = this.jobs.get(error.id);
        if (job) job.status = 'error';
        this.emit('job_error', {
          id: String(error.id),
          file_num: String(error.file_num),
          err: error.error,
        });
        if (job) {
          void this.abortJobWriters(job).then(() => this.jobs.delete(error.id));
        }
        return;
      }
      if (response.digest) {
        const digest = response.digest;
        if (digest.is_upload) {
          const job = this.jobs.get(digest.id);
          const waiter = job?.uploadWaiters.get(digest.file_num);
          if (waiter) {
            job!.uploadWaiters.delete(digest.file_num);
            waiter({ kind: 'confirm', digest });
          } else {
            this.emitOverrideConfirm(digest, job);
          }
          void job;
          return;
        }
        const job = this.jobs.get(digest.id);
        if (job && job.direction === 'download') {
          void this.handleDownloadDigest(job, digest);
        }
        return;
      }
      if (response.block) {
        const block = response.block;
        const job = this.jobs.get(block.id);
        if (!job || job.direction !== 'download') return;
        job.blocks.push({
          fileNum: block.file_num,
          data: block.data,
          compressed: block.compressed,
        });
        this.kickDownloadWrites(job);
        return;
      }
      if (response.done) {
        const done = response.done;
        const job = this.jobs.get(done.id);
        if (job) {
          // Upload jobs receive an echo of our own final FileResponse.done
          // (the server's CM writes then reports done). runUpload is the one
          // that reports upload completion; only downloads finish here.
          if (job.direction === 'download') void this.finishDownload(job, done.file_num);
        } else if (this.ackedUploadDone.has(done.id)) {
          this.ackedUploadDone.delete(done.id);
        } else {
          this.emit('job_done', {
            id: String(done.id),
            file_num: String(done.file_num),
          });
        }
        return;
      }
    }
    const action = message.file_action;
    if (action?.send_confirm) {
      const confirm = action.send_confirm;
      const job = this.jobs.get(confirm.id);
      const waiter = job?.uploadWaiters.get(confirm.file_num);
      if (waiter) {
        job!.uploadWaiters.delete(confirm.file_num);
        waiter(confirm.skip ? { kind: 'skip' } : { kind: 'proceed' });
      }
      return;
    }
    if (action?.cancel) {
      const job = this.jobs.get(action.cancel.id);
      if (job) {
        job.status = 'cancelled';
        void this.abortJobWriters(job);
      }
    }
  }

  close(): void {
    this.closed = true;
    for (const job of this.jobs.values()) {
      job.status = 'cancelled';
      for (const resolver of job.uploadWaiters.values()) resolver({ kind: 'skip' });
      job.uploadWaiters.clear();
      for (const resolver of job.overrideResolvers.values()) resolver(false);
      job.overrideResolvers.clear();
      void this.abortJobWriters(job);
    }
    this.jobs.clear();
    this.cancelledIds.clear();
  }

  private createJob(init: {
    id: number;
    direction: Direction;
    path: string;
    to: string;
    fileNum: number;
    includeHidden: boolean;
  }): TransferJobState {
    return {
      id: init.id,
      direction: init.direction,
      path: init.path,
      to: init.to,
      fileNum: init.fileNum,
      includeHidden: init.includeHidden,
      status: init.direction === 'download' ? 'pending' : 'active',
      files: [],
      total: 0,
      finished: 0,
      currentFile: init.fileNum,
      overrideResolvers: new Map(),
      uploadWaiters: new Map(),
      writers: new Map(),
      writerPromises: new Map(),
      blocks: [],
      writing: false,
      lastProgressAt: 0,
      lastProgressBytes: 0,
    };
  }

  private async send(message: Message): Promise<void> {
    await this.deps.send(message);
  }

  private emit(name: string, payload: Record<string, unknown>): void {
    this.deps.events.emit(name, payload);
  }

  private emitProgress(job: TransferJobState, fileNum: number, force = false): void {
    const now = this.now();
    if (!force && now - job.lastProgressAt < 250) return;
    const elapsed = job.lastProgressAt === 0 ? 0 : (now - job.lastProgressAt) / 1000;
    const speed =
      elapsed > 0 ? (job.finished - job.lastProgressBytes) / elapsed : 0;
    job.lastProgressAt = now;
    job.lastProgressBytes = job.finished;
    this.emit('job_progress', {
      id: String(job.id),
      file_num: String(fileNum),
      speed: String(Math.max(0, speed)),
      finished_size: String(job.finished),
    });
  }

  /**
   * Browser folder uploads skip Flutter's native empty-directory walk. Report
   * the selected folder's empty directories through the existing
   * `send_emptry_dirs` global-event handler, with paths relative to the
   * current remote directory and prefixed by the selected folder name.
   */
  private emitUploadEmptyDirs(request: TransferRequest, source: UploadSource): void {
    const dirs: string[] = [];
    let prefix = (request.path ?? '').trim().replace(/[\\/]+$/, '');
    if (!prefix && request.to) {
      const parts = request.to.split(/[\\/]/).filter(Boolean);
      prefix = parts.length > 0 ? parts[parts.length - 1] : '';
    }
    for (const dir of source.emptyDirs ?? []) {
      const cleaned = String(dir ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (!cleaned) continue;
      dirs.push(prefix ? `${prefix}/${cleaned}` : cleaned);
    }
    // A selected folder that contains no files other than its own empty
    // directory still has to exist on the remote side.
    if (source.files.length === 0 && dirs.length === 0 && prefix) {
      dirs.push(prefix);
    }
    if (dirs.length > 0) {
      this.emit('send_emptry_dirs', { dirs: JSON.stringify(dirs) });
    }
  }

  private async sendConfirm(
    id: number,
    fileNum: number,
    overwrite: boolean
  ): Promise<void> {
    const request: FileTransferSendConfirmRequest = overwrite
      ? { id, file_num: fileNum, offset_blk: 0 }
      : { id, file_num: fileNum, skip: true };
    await this.send({ file_action: { send_confirm: request } });
  }

  private async runUpload(job: TransferJobState): Promise<void> {
    try {
      for (let index = 0; index < job.files.length; index++) {
        if (job.status === 'cancelled') return;
        const entry = job.files[index];
        const local = this.localFileFor(job, index);
        if (!local) throw new Error(`missing local file for ${entry.name}`);
        job.currentFile = index;
        const decision = await this.requestUploadDecision(job, index, entry);
        if (decision.kind === 'skip') {
          continue;
        }
        if (decision.kind === 'confirm') {
          let overwrite = job.strategy;
          if (overwrite === undefined) {
            const resolver = new Promise<boolean>((resolve) => {
              job.overrideResolvers.set(index, resolve);
            });
            this.emitOverrideConfirm(
              { ...decision.digest, id: job.id, file_num: index },
              job
            );
            overwrite = await resolver;
          }
          if ((job.status as JobStatus) === 'cancelled') return;
          await this.sendConfirm(job.id, index, overwrite);
          if (!overwrite) continue;
        }
        await this.uploadFileContents(job, index, local);
      }
      if (job.status !== 'cancelled') {
        this.ackedUploadDone.add(job.id);
        await this.send({
          file_response: { done: { id: job.id, file_num: job.files.length } },
        });
        job.status = 'done';
        this.emitProgress(job, Math.max(0, job.files.length - 1), true);
        this.emit('job_done', {
          id: String(job.id),
          file_num: String(Math.max(0, job.files.length - 1)),
        });
        this.jobs.delete(job.id);
      }
    } catch (error) {
      if ((job.status as JobStatus) === 'cancelled') return;
      job.status = 'error';
      this.emit('job_error', {
        id: String(job.id),
        file_num: String(job.currentFile),
        err: error instanceof Error ? error.message : String(error),
      });
      this.jobs.delete(job.id);
    }
  }

  private localFileFor(job: TransferJobState, index: number): LocalFile | undefined {
    const files = job.localFiles ?? [];
    if (job.files.length === 1 && job.files[0].name === '') return files[0];
    return files.find((file) => file.relativePath === job.files[index].name);
  }

  private requestUploadDecision(
    job: TransferJobState,
    index: number,
    entry: FileEntry
  ): Promise<UploadDecision> {
    const decision = new Promise<UploadDecision>((resolve) => {
      job.uploadWaiters.set(index, resolve);
    });
    void this.send({
      file_response: {
        digest: {
          id: job.id,
          file_num: index,
          last_modified: entry.modified_time,
          file_size: entry.size,
          is_upload: false,
          is_identical: false,
          transferred_size: 0,
          is_resume: false,
        },
      },
    });
    return decision;
  }

  private async uploadFileContents(
    job: TransferJobState,
    index: number,
    local: LocalFile
  ): Promise<void> {
    const reader = local.stream().getReader();
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) break;
        const chunk = result.value;
        if (!chunk || chunk.length === 0) continue;
        for (let offset = 0; offset < chunk.length; offset += BLOCK_SIZE) {
          if (job.status === 'cancelled') return;
          const slice = chunk.subarray(offset, Math.min(offset + BLOCK_SIZE, chunk.length));
          await this.send({
            file_response: {
              block: {
                id: job.id,
                file_num: index,
                data: slice,
                compressed: false,
                blk_id: 0,
              },
            },
          });
          job.finished += slice.length;
          this.emitProgress(job, index);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private emitOverrideConfirm(
    digest: FileTransferDigest,
    job?: TransferJobState,
    readPath?: string
  ): void {
    this.emit('override_file_confirm', {
      id: String(digest.id),
      file_num: String(digest.file_num),
      read_path: readPath || job?.to || job?.path || '',
      is_upload: String(digest.is_upload),
      is_identical: String(digest.is_identical),
    });
  }

  private downloadRelativePath(job: TransferJobState, fileNum: number): string {
    const entry = job.files[fileNum];
    const pathParts = (job.path || job.to || '').split(/[\\/]/).filter(Boolean);
    const baseName = pathParts.length > 0 ? pathParts[pathParts.length - 1] : 'download';
    if (job.files.length === 1 && (!entry || entry.name === '')) return baseName;
    return `${baseName}/${entry ? entry.name : ''}`;
  }

  private downloadDisplayPath(
    job: TransferJobState,
    fileNum: number,
    relativePath: string
  ): string {
    const entry = job.files[fileNum];
    if (entry && entry.name !== '') return relativePath;
    return job.to || relativePath;
  }

  private async handleDownloadDigest(
    job: TransferJobState,
    digest: FileTransferDigest
  ): Promise<void> {
    if (job.status === 'cancelled' || job.status === 'error') return;
    job.status = 'active';
    if (job.writerPromises.has(digest.file_num)) return;
    if (!this.deps.sink) {
      await this.failDownloadJob(job, 'File System Access is unavailable', digest.file_num);
      return;
    }
    const sink = this.deps.sink;
    const request: DownloadJob = {
      id: job.id,
      fileNum: digest.file_num,
      relativePath: this.downloadRelativePath(job, digest.file_num),
      totalBytes: digest.file_size,
    };
    const promise = (async (): Promise<WritableWriter | null> => {
      // Never create or truncate a destination before checking whether an
      // existing local file needs user confirmation.
      const existing = sink.stat ? await sink.stat(request) : undefined;
      if (jobStopped(job)) return null;
      if (existing) {
        let overwrite = job.strategy;
        if (overwrite === undefined) {
          const resolver = new Promise<boolean>((resolve) => {
            job.overrideResolvers.set(digest.file_num, resolve);
          });
          const localIsIdentical =
            existing.size === digest.file_size &&
            Math.floor(existing.lastModified / 1000) === digest.last_modified;
          this.emitOverrideConfirm(
            {
              ...digest,
              last_modified: Math.floor(existing.lastModified / 1000),
              file_size: existing.size,
              is_identical: localIsIdentical,
            },
            job,
            this.downloadDisplayPath(job, digest.file_num, request.relativePath)
          );
          overwrite = await resolver;
          if (jobStopped(job)) return null;
        }
        if (!overwrite) {
          await this.sendConfirm(job.id, digest.file_num, false);
          return null;
        }
      }
      if (jobStopped(job)) return null;
      const writer = await sink.open(request);
      if (jobStopped(job)) {
        await writer.abort();
        return null;
      }
      job.writers.set(digest.file_num, writer);
      await this.sendConfirm(job.id, digest.file_num, true);
      return writer;
    })();
    job.writerPromises.set(digest.file_num, promise);
    try {
      const writer = await promise;
      if (writer && !jobStopped(job)) {
        this.kickDownloadWrites(job);
      }
    } catch (error) {
      job.writerPromises.delete(digest.file_num);
      if ((job.status as JobStatus) === 'cancelled') return;
      await this.failDownloadJob(job, errorMessage(error), digest.file_num);
    }
  }

  private kickDownloadWrites(job: TransferJobState): void {
    if (job.writing) return;
    job.writing = true;
    const run = (async () => {
      try {
        while (job.blocks.length > 0 && job.status !== 'cancelled') {
          const block = job.blocks[0];
          const writerPromise = job.writerPromises.get(block.fileNum);
          if (!writerPromise) break;
          let writer: WritableWriter | null;
          try {
            writer = await writerPromise;
          } catch (_) {
            job.blocks.shift();
            continue;
          }
          if (!writer) {
            job.blocks.shift();
            continue;
          }
          job.currentFile = block.fileNum;
          let data = block.data;
          if (block.compressed) data = await decompressZstd(data);
          await writer.write(data);
          job.blocks.shift();
          job.finished += data.length;
          this.emitProgress(job, block.fileNum);
        }
      } catch (error) {
        if (job.status !== 'cancelled') {
          await this.failDownloadJob(
            job,
            error instanceof Error ? error.message : String(error),
            job.currentFile
          );
        }
      } finally {
        job.writing = false;
        job.writeDrain = undefined;
      }
    })();
    job.writeDrain = run;
    void run;
  }

  /** Wait until every queued download block has been written to its writer. */
  private async waitForDownloadWrites(job: TransferJobState): Promise<void> {
    while (job.writing || job.blocks.length > 0) {
      if (job.status !== 'active' && job.status !== 'pending') return;
      const drain = job.writeDrain;
      if (drain) {
        await drain.catch(() => {});
        continue;
      }
      if (!job.writing && job.blocks.length > 0) {
        const before = job.blocks.length;
        this.kickDownloadWrites(job);
        if (job.writeDrain) await job.writeDrain.catch(() => {});
        if (job.blocks.length >= before && !job.writing) break;
        continue;
      }
      break;
    }
  }

  private async failDownloadJob(
    job: TransferJobState,
    message: string,
    fileNum: number
  ): Promise<void> {
    job.status = 'error';
    await this.abortJobWriters(job);
    this.emit('job_error', {
      id: String(job.id),
      file_num: String(fileNum),
      err: message,
    });
    try {
      await this.deps.sink?.abortJob?.(job.id);
    } catch (_) {
      // The picked destination handle may already be gone.
    }
    try {
      await this.send({ file_action: { cancel: { id: job.id } } });
    } catch (_) {
      // The connection may already be gone; the local job error is what matters.
    }
    this.jobs.delete(job.id);
  }

  private async finishDownload(job: TransferJobState, fileNum: number): Promise<void> {
    await this.waitForDownloadWrites(job);
    if (job.status !== 'active' && job.status !== 'pending') return;
    for (const [writerFileNum, writer] of job.writers) {
      try {
        await writer.close();
      } catch (error) {
        if (jobStopped(job)) return;
        await this.failDownloadJob(
          job,
          `Failed to save file: ${errorMessage(error)}`,
          writerFileNum
        );
        return;
      }
      if (jobStopped(job)) return;
    }
    job.writers.clear();
    job.writerPromises.clear();
    job.status = 'done';
    this.emitProgress(job, Math.max(0, fileNum - 1), true);
    this.emit('job_done', {
      id: String(job.id),
      file_num: String(fileNum),
    });
    this.jobs.delete(job.id);
    try {
      await this.deps.sink?.abortJob?.(job.id);
    } catch (_) {
      // Releasing the picked directory handle is best effort.
    }
  }

  private async abortJobWriters(job: TransferJobState): Promise<void> {
    const writers = [...job.writers.values()];
    job.writers.clear();
    job.writerPromises.clear();
    job.blocks = [];
    for (const writer of writers) {
      try {
        await writer.abort();
      } catch (_) {
        // Already closed or aborted.
      }
    }
  }
}

export type { DownloadJob, WritableWriter } from './types';
export type { LocalFile, TransferRequest } from './types';
