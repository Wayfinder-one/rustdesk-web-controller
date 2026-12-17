import { DownloadJob, LocalFile, WritableWriter } from './types';

const RESERVED_WINDOWS_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export function safeRelativePath(path: string): string[] {
  if (typeof path !== 'string' || path.length === 0) {
    throw new Error('Invalid file name');
  }
  if (path.includes('\0')) throw new Error('Invalid file name');
  const parts = path.split(/[\\/]/);
  if (parts.length === 0) throw new Error('Invalid file name');
  for (const part of parts) {
    if (
      part.length === 0 ||
      part === '.' ||
      part === '..' ||
      part.length > 255 ||
      /[\\/:*?"<>|\x00-\x1f]/.test(part) ||
      /[. ]$/.test(part) ||
      RESERVED_WINDOWS_NAMES.test(part)
    ) {
      throw new Error('Invalid file name');
    }
  }
  return parts;
}

function fileStream(file: File): ReadableStream<Uint8Array> {
  if (typeof (file as any).stream === 'function') {
    return (file as any).stream() as ReadableStream<Uint8Array>;
  }
  const size = file.size;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (offset >= size) {
        controller.close();
        return;
      }
      const end = Math.min(offset + 128 * 1024, size);
      const buffer = await file.slice(offset, end).arrayBuffer();
      controller.enqueue(new Uint8Array(buffer));
      offset = end;
    },
  });
}

function localFileFromBrowserFile(file: File, relativePath: string): LocalFile {
  const modifiedTime = Number.isFinite(file.lastModified)
    ? Math.floor(file.lastModified / 1000)
    : 0;
  return {
    name: file.name,
    relativePath,
    size: file.size,
    modifiedTime,
    stream: () => fileStream(file),
  };
}

export interface DirectoryListing {
  files: LocalFile[];
  emptyDirs: string[];
}

export async function readDirectoryHandle(
  directory: FileSystemDirectoryHandle,
  prefix = ''
): Promise<DirectoryListing> {
  const files: LocalFile[] = [];
  const emptyDirs: string[] = [];
  let childCount = 0;
  for await (const child of directory.values()) {
    childCount++;
    const relativePath = prefix ? `${prefix}/${child.name}` : child.name;
    if (child.kind === 'file') {
      const file = await (child as FileSystemFileHandle).getFile();
      files.push(localFileFromBrowserFile(file, relativePath));
    } else {
      const nested = await readDirectoryHandle(
        child as FileSystemDirectoryHandle,
        relativePath
      );
      files.push(...nested.files);
      emptyDirs.push(...nested.emptyDirs);
      if (nested.files.length === 0 && nested.emptyDirs.length === 0) {
        emptyDirs.push(relativePath);
      }
    }
  }
  if (childCount === 0 && prefix !== '') {
    emptyDirs.push(prefix);
  }
  return { files, emptyDirs };
}

export class BrowserFileSource {
  readonly filesList: LocalFile[];
  readonly emptyDirs: string[];

  constructor(files: LocalFile[], emptyDirs: string[] = []) {
    this.filesList = files;
    this.emptyDirs = emptyDirs;
  }

  async *files(): AsyncIterable<LocalFile> {
    for (const file of this.filesList) yield file;
  }

  static fromFile(file: File): BrowserFileSource {
    return new BrowserFileSource([localFileFromBrowserFile(file, file.name)]);
  }

  static async fromDirectoryHandle(
    handle: FileSystemDirectoryHandle
  ): Promise<BrowserFileSource> {
    const result = await readDirectoryHandle(handle);
    return new BrowserFileSource(result.files, result.emptyDirs);
  }
}

export interface BrowserFileSinkOptions {
  pickDirectory?: () => Promise<FileSystemDirectoryHandle>;
}

function isNotFoundError(error: unknown): boolean {
  const name = (error as any)?.name;
  return name === 'NotFoundError' || name === 'TypeMismatchError';
}

export class BrowserFileSink {
  private roots = new Map<number, FileSystemDirectoryHandle>();
  private rootPick?: Promise<FileSystemDirectoryHandle>;

  constructor(private options: BrowserFileSinkOptions = {}) {}

  private async pickDirectory(): Promise<FileSystemDirectoryHandle> {
    if (this.options.pickDirectory) return this.options.pickDirectory();
    const picker = (globalThis as any).showDirectoryPicker;
    if (typeof picker !== 'function') {
      throw new Error('File System Access is unavailable in this browser');
    }
    return picker({ mode: 'readwrite' });
  }

  private acquireRoot(): Promise<FileSystemDirectoryHandle> {
    if (!this.rootPick) {
      this.rootPick = this.pickDirectory().finally(() => {
        this.rootPick = undefined;
      });
    }
    return this.rootPick;
  }

  /**
   * Ask for the destination directory from the click that starts a download.
   * All jobs in the same selection batch share one picker call; later batches
   * prompt again.
   */
  async prepareDownload(jobId: number): Promise<void> {
    const root = await this.acquireRoot();
    this.roots.set(jobId, root);
  }

  /** Look up an existing destination without creating or truncating anything. */
  async stat(job: DownloadJob): Promise<{ size: number; lastModified: number } | undefined> {
    const parts = safeRelativePath(job.relativePath);
    const root = this.roots.get(job.id);
    if (!root) throw new Error('Download destination is not selected');
    let directory = root;
    for (let i = 0; i < parts.length - 1; i++) {
      try {
        directory = await directory.getDirectoryHandle(parts[i]);
      } catch (error) {
        if (isNotFoundError(error)) return undefined;
        throw error;
      }
    }
    try {
      const handle = await directory.getFileHandle(parts[parts.length - 1]);
      const file = await handle.getFile();
      return { size: file.size, lastModified: file.lastModified };
    } catch (error) {
      if (isNotFoundError(error)) return undefined;
      throw error;
    }
  }

  async open(job: DownloadJob): Promise<WritableWriter> {
    const parts = safeRelativePath(job.relativePath);
    let root = this.roots.get(job.id);
    if (!root) {
      root = await this.acquireRoot();
      this.roots.set(job.id, root);
    }
    let directory = root;
    for (let i = 0; i < parts.length - 1; i++) {
      directory = await directory.getDirectoryHandle(parts[i], { create: true });
    }
    const name = parts[parts.length - 1];
    const handle = await directory.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    let closed = false;
    let closing = false;
    let aborted = false;
    const writer: WritableWriter = {
      write: async (chunk: Uint8Array) => {
        if (closed || closing || aborted) throw new Error('file writer is closed');
        await writable.write(chunk);
      },
      close: async () => {
        if (closed || closing || aborted) return;
        closing = true;
        try {
          await writable.close();
          closed = true;
        } finally {
          closing = false;
        }
      },
      abort: async () => {
        // Even after a failed close(), try to release the underlying stream.
        if (closed || aborted) return;
        aborted = true;
        try {
          if (typeof writable.abort === 'function') await writable.abort();
          else await writable.close();
        } catch (_) {
          // The browser may have already aborted the writer.
        }
      },
    };
    return writer;
  }

  async abortJob(jobId: number): Promise<void> {
    this.roots.delete(jobId);
  }
}

export interface BrowserSelectedEntry {
  handleIndex: number;
  entry: Record<string, unknown>;
}

type SelectedHandle =
  | { kind: 'file'; handle: FileSystemFileHandle }
  | { kind: 'directory'; handle: FileSystemDirectoryHandle };

export interface FilePickerHost {
  showOpenFilePicker?(options: { multiple: boolean }): Promise<FileSystemFileHandle[]>;
  showDirectoryPicker?(): Promise<FileSystemDirectoryHandle>;
}

export class BrowserFilePicker {
  private nextHandle = 1;
  private handles = new Map<number, SelectedHandle>();
  private host: FilePickerHost;

  constructor(host?: FilePickerHost) {
    this.host =
      host ??
      ({
        showOpenFilePicker: (globalThis as any).showOpenFilePicker,
        showDirectoryPicker: (globalThis as any).showDirectoryPicker,
      } as FilePickerHost);
  }

  isAvailable(isFolder = false): boolean {
    return typeof (isFolder ? this.host.showDirectoryPicker : this.host.showOpenFilePicker) ===
      'function';
  }

  async select(isFolder: boolean): Promise<BrowserSelectedEntry[]> {
    if (isFolder) {
      if (typeof this.host.showDirectoryPicker !== 'function') {
        throw new Error('Directory picker is unavailable in this browser');
      }
      const handle = await this.host.showDirectoryPicker();
      const handleIndex = this.nextHandle++;
      this.handles.set(handleIndex, { kind: 'directory', handle });
      return [
        {
          handleIndex,
          entry: {
            entry_type: 0,
            name: handle.name,
            size: 0,
            modified_time: Math.floor(Date.now() / 1000),
          },
        },
      ];
    }
    if (typeof this.host.showOpenFilePicker !== 'function') {
      throw new Error('File picker is unavailable in this browser');
    }
    const handles = await this.host.showOpenFilePicker({ multiple: true });
    const entries: BrowserSelectedEntry[] = [];
    for (const handle of handles) {
      const file = await handle.getFile();
      const handleIndex = this.nextHandle++;
      this.handles.set(handleIndex, { kind: 'file', handle });
      entries.push({
        handleIndex,
        entry: {
          entry_type: 4,
          name: file.name,
          size: file.size,
          modified_time: Math.floor(file.lastModified / 1000),
        },
      });
    }
    return entries;
  }

  async sourceFor(handleIndex: number): Promise<{
    files: LocalFile[];
    isDirectory: boolean;
    emptyDirs: string[];
  }> {
    const selected = this.handles.get(handleIndex);
    if (!selected) throw new Error('Local file selection has expired');
    if (selected.kind === 'file') {
      const file = await selected.handle.getFile();
      return {
        files: [localFileFromBrowserFile(file, file.name)],
        isDirectory: false,
        emptyDirs: [],
      };
    }
    const listing = await readDirectoryHandle(selected.handle);
    return { files: listing.files, isDirectory: true, emptyDirs: listing.emptyDirs };
  }

  drop(handleIndex: number): void {
    this.handles.delete(handleIndex);
  }

  clear(): void {
    this.handles.clear();
  }
}
