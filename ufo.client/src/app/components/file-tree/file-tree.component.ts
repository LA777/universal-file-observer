import {
  AfterViewChecked,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  EventEmitter,
  Input,
  OnChanges,
  OnDestroy,
  Output,
  SimpleChanges,
} from '@angular/core';
import { MatIconModule } from '@angular/material/icon';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { EMPTY, Observable, Subscription, catchError, expand, map, of, tap, toArray } from 'rxjs';
import { Folder, FsItemUi } from '../../models/models';
import { FileService } from '../../services/file.service';
import { fullNameOf } from '../../shared/fs-item';

/** A folder line in the tree. */
export interface FolderTreeRow {
  kind: 'folder';
  path: string;
  name: string;
  depth: number;
  isCurrent: boolean;
  isExpanded: boolean;
  isLoading: boolean;
  /**
   * False only once the folder has been read and turned out to hold nothing the
   * tree would show. An unread folder gets the benefit of the doubt, because
   * reading every folder on screen just to hide a few chevrons is not worth it.
   */
  hasChildren: boolean;
}

/** A file line in the tree. Only the current folder's files are ever shown. */
export interface FileTreeRow {
  kind: 'file';
  item: FsItemUi;
  name: string;
  depth: number;
  isSelected: boolean;
}

export type TreeRow = FolderTreeRow | FileTreeRow;

export interface TreeLoadFailure {
  error: unknown;
  path: string;
}

/**
 * The panel's folder as a tree.
 *
 * Everything the tree shows is derived from one fact - which folder the panel is
 * standing in. The folders above it are expanded, so the user can see where they
 * are; everything else is collapsed, so the tree does not grow with every folder
 * visited. Files appear under the current folder alone: they are what the
 * toolbar acts on, and showing another folder's files would suggest otherwise.
 *
 * Clicking a folder does not open it here - it asks the panel to navigate, and
 * the tree redraws around wherever the panel lands. That keeps tabs, history and
 * the other pane's Copy target exactly as they are in the list view.
 */
@Component({
  selector: 'app-file-tree',
  standalone: true,
  templateUrl: './file-tree.component.html',
  styleUrl: './file-tree.component.css',
  // Eager for the reason the panel is: flags are set on the listing's own
  // objects in place, and the file rows read them straight off those objects.
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [MatIconModule, MatProgressBarModule],
})
export class FileTreeComponent implements OnChanges, AfterViewChecked, OnDestroy {
  /** The folder the panel is standing in. */
  @Input() folder: Folder | null = null;
  /**
   * The panel's listing of that folder. The file rows are these very objects, so
   * a selection handed back is something the toolbar can act on directly.
   */
  @Input() folderData: FsItemUi[] = [];
  /** The panel's top-level locations - drives, or the allowed roots. */
  @Input() roots: string[] = [];

  /** A folder was clicked: the panel should go there. */
  @Output() folderSelected = new EventEmitter<string>();
  /** The selected files, in the order the tree shows them. */
  @Output() selectionChanged = new EventEmitter<FsItemUi[]>();
  /** A folder could not be read while expanding it. */
  @Output() loadFailed = new EventEmitter<TreeLoadFailure>();

  rows: TreeRow[] = [];

  /** True while the folders above the current one are being read. */
  isResolving = false;

  /**
   * Every folder read so far, by path. Kept for as long as the tree is on
   * screen, so walking up and down a branch costs one request per new folder
   * rather than one per ancestor per click. The current folder's entry is
   * replaced every time the panel re-reads it.
   */
  private readonly listings = new Map<string, Folder>();
  private expandedPaths = new Set<string>();
  private readonly loadingPaths = new Set<string>();
  private selectedPaths = new Set<string>();
  /** Where a Shift+click range starts. */
  private anchorPath: string | null = null;

  /** Top of the tree down to the current folder. */
  private chainPaths: string[] = [];
  private currentPath: string | null = null;
  private currentFiles: FsItemUi[] = [];

  private chainSubscription?: Subscription;
  private readonly expandSubscriptions = new Subscription();
  private isScrollPending = false;

  constructor(
    private fileService: FileService,
    private elementRef: ElementRef<HTMLElement>,
  ) {}

  ngOnChanges(changes: SimpleChanges) {
    if (changes['folderData']) {
      this.currentFiles = sortByName(
        (this.folderData ?? []).filter(item => item.isFile && !item.isDraft),
        fullNameOf,
      );
      // The panel drops its own selection whenever it re-reads the folder, so
      // this one goes too - a highlighted row the toolbar no longer acts on
      // would be a lie about what Delete is going to delete.
      this.selectedPaths = new Set<string>();
      this.anchorPath = null;
    }

    if (changes['folder'] && this.folder) {
      this.listings.set(this.folder.fullPath, this.folder);

      if (this.folder.fullPath !== this.currentPath) {
        this.currentPath = this.folder.fullPath;
        this.resolveChain(this.folder);
        return;
      }
    }

    this.rebuildRows();
  }

  ngAfterViewChecked() {
    if (!this.isScrollPending) {
      return;
    }

    this.isScrollPending = false;
    this.elementRef.nativeElement
      .querySelector('.tree-row.current')
      ?.scrollIntoView({ block: 'nearest' });
  }

  ngOnDestroy() {
    this.chainSubscription?.unsubscribe();
    this.expandSubscriptions.unsubscribe();
  }

  onFolderClick(row: FolderTreeRow) {
    if (!row.isCurrent) {
      this.folderSelected.emit(row.path);
    }
  }

  /** The chevron: opens or closes a branch without going anywhere. */
  onToggle(row: FolderTreeRow, event: MouseEvent) {
    // The row itself navigates on click; the chevron must not.
    event.stopPropagation();

    if (this.expandedPaths.has(row.path)) {
      this.expandedPaths.delete(row.path);

      // Folding up the branch the files hang from hides them, and the toolbar
      // must not go on acting on rows that are no longer on screen.
      if (this.chainPaths.includes(row.path) && this.selectedPaths.size > 0) {
        this.selectedPaths = new Set<string>();
        this.anchorPath = null;
        this.selectionChanged.emit([]);
      }

      this.rebuildRows();
      return;
    }

    this.expandedPaths.add(row.path);

    // Collapsed and reopened while the first read is still out: that read will
    // open it when it lands, and a second one would only race it.
    if (this.listings.has(row.path) || this.loadingPaths.has(row.path)) {
      this.rebuildRows();
      return;
    }

    this.loadingPaths.add(row.path);
    this.rebuildRows();

    this.expandSubscriptions.add(this.listingOf(row.path).subscribe({
      next: () => {
        this.loadingPaths.delete(row.path);
        this.rebuildRows();
      },
      error: (error) => {
        this.loadingPaths.delete(row.path);
        this.expandedPaths.delete(row.path);
        this.rebuildRows();
        this.loadFailed.emit({ error, path: row.path });
      },
    }));
  }

  /** Click, Ctrl+click and Shift+click, as a file manager's list answers them. */
  onFileClick(row: FileTreeRow, event: MouseEvent) {
    const path = row.item.fullPath;

    if (event.shiftKey && this.anchorPath) {
      const anchorIndex = this.currentFiles.findIndex(item => item.fullPath === this.anchorPath);
      const clickedIndex = this.currentFiles.findIndex(item => item.fullPath === path);
      const [start, end] = anchorIndex <= clickedIndex
        ? [anchorIndex, clickedIndex]
        : [clickedIndex, anchorIndex];
      const range = this.currentFiles.slice(Math.max(0, start), end + 1).map(item => item.fullPath);

      this.selectedPaths = event.ctrlKey || event.metaKey
        ? new Set([...this.selectedPaths, ...range])
        : new Set(range);
    } else if (event.ctrlKey || event.metaKey) {
      if (!this.selectedPaths.delete(path)) {
        this.selectedPaths.add(path);
      }

      this.anchorPath = path;
    } else {
      this.selectedPaths = new Set([path]);
      this.anchorPath = path;
    }

    this.rebuildRows();
    this.selectionChanged.emit(this.currentFiles.filter(item => this.selectedPaths.has(item.fullPath)));
  }

  trackRow(_: number, row: TreeRow): string {
    return row.kind === 'folder' ? `folder:${row.path}` : `file:${row.item.fullPath}`;
  }

  /**
   * Reads the folders above the current one, up to the highest the server will
   * open. The server only reports a parent the caller may actually open, so
   * following `parentFolderPath` stops at the allowed root on a restricted host
   * and at the drive on an unrestricted one.
   */
  private resolveChain(folder: Folder) {
    this.chainSubscription?.unsubscribe();
    this.isResolving = true;

    this.chainSubscription = of(folder).pipe(
      expand(listing => listing.hasParent && listing.parentFolderPath
        // An ancestor that cannot be read ends the climb rather than the tree:
        // everything below it is still worth showing.
        ? this.listingOf(listing.parentFolderPath).pipe(catchError(() => EMPTY))
        : EMPTY),
      toArray(),
    ).subscribe(chain => {
      this.isResolving = false;
      this.chainPaths = chain.map(listing => listing.fullPath).reverse();
      // A fresh start on every navigation: the way down to here is open, and
      // whatever else was opened along the way is folded back up.
      this.expandedPaths = new Set(this.chainPaths);
      this.isScrollPending = true;
      this.rebuildRows();
    });
  }

  private listingOf(path: string): Observable<Folder> {
    const cached = this.listings.get(path);

    if (cached) {
      return of(cached);
    }

    return this.fileService.getFolder(path).pipe(
      map(listing => {
        // A 204 arrives as a null body: nothing to draw, and saying so beats a
        // branch that opens onto nothing.
        if (!listing) {
          throw new Error('The server returned no content for this folder.');
        }

        return listing;
      }),
      tap(listing => this.listings.set(path, listing)),
    );
  }

  private rebuildRows() {
    const rows: TreeRow[] = [];

    for (const topPath of this.topPaths()) {
      this.appendFolder(rows, topPath, 0);
    }

    this.rows = rows;
  }

  /**
   * The tree's first level: the top of the current branch, then the panel's
   * other roots, collapsed, so another drive is one click away as it is in the
   * button row.
   */
  private topPaths(): string[] {
    const chainTop = this.chainPaths[0];
    const paths = chainTop ? [chainTop] : [];

    for (const root of this.roots ?? []) {
      if (!paths.some(path => isSamePath(path, root))) {
        paths.push(root);
      }
    }

    // Kept in the order the panel lists its roots, so the tree and the button
    // row agree; the current branch goes first only when it is not one of them.
    const rootIndex = (path: string) => (this.roots ?? []).findIndex(root => isSamePath(root, path));

    return paths.sort((left, right) => {
      const leftIndex = rootIndex(left);
      const rightIndex = rootIndex(right);

      return (leftIndex < 0 ? -1 : leftIndex) - (rightIndex < 0 ? -1 : rightIndex);
    });
  }

  private appendFolder(rows: TreeRow[], path: string, depth: number, name?: string) {
    const listing = this.listings.get(path);
    const isCurrent = path === this.currentPath;
    const childFolders = [...(listing?.childFolders ?? [])];
    const chainChild = this.chainChildOf(path);

    // A cached listing can predate the folder the panel has since walked into -
    // one created or renamed in the other pane. The way down is known from the
    // chain itself, so it is drawn whether or not the cache has heard of it.
    if (listing && chainChild && !childFolders.some(folder => folder.fullPath === chainChild)) {
      childFolders.push({ fullPath: chainChild, name: this.listings.get(chainChild)?.name || folderLabelOf(chainChild) } as Folder);
    }

    const subfolders = sortByName(childFolders, folder => folder.name);
    const files = isCurrent ? this.currentFiles : [];
    // Open as soon as it is asked to be, not only once its listing arrives: a
    // branch still being read must look open, or the next click on its chevron
    // reads as "open" to the user and as "close" here, and cancels itself.
    const isExpanded = this.expandedPaths.has(path) && (!!listing || this.loadingPaths.has(path));

    rows.push({
      kind: 'folder',
      path,
      name: name || listing?.name || folderLabelOf(path),
      depth,
      isCurrent,
      isExpanded,
      isLoading: this.loadingPaths.has(path),
      hasChildren: !listing || subfolders.length > 0 || files.length > 0,
    });

    if (!isExpanded) {
      return;
    }

    for (const subfolder of subfolders) {
      this.appendFolder(rows, subfolder.fullPath, depth + 1, subfolder.name);
    }

    for (const file of files) {
      rows.push({
        kind: 'file',
        item: file,
        name: fullNameOf(file),
        depth: depth + 1,
        isSelected: this.selectedPaths.has(file.fullPath),
      });
    }
  }

  /** The next folder down the current branch from this one, if it is on it. */
  private chainChildOf(path: string): string | undefined {
    const index = this.chainPaths.indexOf(path);

    return index >= 0 ? this.chainPaths[index + 1] : undefined;
  }
}

function sortByName<T>(items: T[], nameOf: (item: T) => string): T[] {
  return [...items].sort((left, right) =>
    nameOf(left).localeCompare(nameOf(right), undefined, { numeric: true, sensitivity: 'base' }));
}

/**
 * Whether two paths name the same folder, ignoring a trailing separator - the
 * server hands roots back as "C:\\" and listings may not carry one. A Windows
 * path also ignores case: the server keeps the case a path was typed in, so
 * "c:\\users" climbs to "c:\\", which is the same drive as the root "C:\\".
 */
function isSamePath(left: string, right: string): boolean {
  const trimmed = (path: string) => path.length > 1 ? path.replace(/[\\/]+$/, '') : path;
  const isWindowsPath = (path: string) => /^[A-Za-z]:/.test(path) || path.startsWith('\\\\');

  if (isWindowsPath(left) && isWindowsPath(right)) {
    return trimmed(left).toLowerCase() === trimmed(right).toLowerCase();
  }

  return trimmed(left) === trimmed(right);
}

/** A folder's last segment, or the path itself for a root, which has none. */
function folderLabelOf(path: string): string {
  const segments = path.split(/[\\/]+/).filter(segment => segment.length > 0);

  return segments.length > 0 ? segments[segments.length - 1] : path;
}
