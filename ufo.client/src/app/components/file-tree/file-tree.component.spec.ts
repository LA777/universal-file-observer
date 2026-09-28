import { SimpleChange } from '@angular/core';
import { Observable, Subject, of, throwError } from 'rxjs';
import { FileTreeComponent, FileTreeRow, FolderTreeRow, TreeRow } from './file-tree.component';
import { Folder, FsItemUi } from '../../models/models';
import { FileService } from '../../services/file.service';

/**
 * The tree's shape is derived entirely from where the panel is standing, so
 * these drive it the way the panel does - by handing it a folder - and read back
 * the rows it would draw.
 */
describe('FileTreeComponent', () => {
  /** /library/photos/2024, with a sibling beside each level and a file in each. */
  const disk: Record<string, Folder> = {
    '/library': folder('/library', null, ['/library/photos', '/library/music'], ['readme.txt']),
    '/library/photos': folder('/library/photos', '/library', ['/library/photos/2024', '/library/photos/2023'], ['cover.jpg']),
    '/library/photos/2024': folder('/library/photos/2024', '/library/photos', ['/library/photos/2024/trip'], ['b.jpg', 'a.jpg']),
    '/library/photos/2024/trip': folder('/library/photos/2024/trip', '/library/photos/2024', [], ['c.jpg']),
    '/library/music': folder('/library/music', '/library', [], []),
  };

  let requestedPaths: string[];
  let component: FileTreeComponent;

  beforeEach(() => {
    requestedPaths = [];
    const fileService = {
      getFolder: (path: string): Observable<Folder> => {
        requestedPaths.push(path);
        const listing = disk[path];

        return listing ? of(clone(listing)) : throwError(() => new Error(`no ${path}`));
      },
    } as unknown as FileService;

    component = new FileTreeComponent(fileService, { nativeElement: document.createElement('div') } as never);
    component.roots = ['/library', '/workspace'];
  });

  function standIn(path: string) {
    const listing = clone(disk[path]);
    component.folder = listing;
    component.folderData = listingRows(listing);
    component.ngOnChanges({
      folder: new SimpleChange(null, component.folder, false),
      folderData: new SimpleChange(null, component.folderData, false),
    });
  }

  function describeRows(rows: TreeRow[]): string[] {
    return rows.map(row => {
      const indent = '  '.repeat(row.depth);

      if (row.kind === 'file') {
        return `${indent}${row.name}${row.isSelected ? ' *' : ''}`;
      }

      const marker = !row.hasChildren ? '·' : row.isExpanded ? 'v' : '>';

      return `${indent}${marker} ${row.name}${row.isCurrent ? ' (current)' : ''}`;
    });
  }

  function folderRow(path: string): FolderTreeRow {
    return component.rows.find(row => row.kind === 'folder' && row.path === path) as FolderTreeRow;
  }

  function fileRow(name: string): FileTreeRow {
    return component.rows.find(row => row.kind === 'file' && row.name === name) as FileTreeRow;
  }

  it('expands the way down to the current folder and shows files only there', () => {
    standIn('/library/photos/2024');

    // Sorted by name, folders before files, and the other root left collapsed.
    expect(describeRows(component.rows)).toEqual([
      'v library',
      '  > music',
      '  v photos',
      '    > 2023',
      '    v 2024 (current)',
      '      > trip',
      '      a.jpg',
      '      b.jpg',
      '> workspace',
    ]);
  });

  it('reads each ancestor once and reuses it when walking down the branch', () => {
    standIn('/library/photos/2024');
    requestedPaths = [];

    standIn('/library/photos/2024/trip');

    expect(requestedPaths).toEqual([]);
  });

  it('folds everything off the new branch back up after a navigation', () => {
    standIn('/library/photos/2024');
    component.onToggle(folderRow('/library/music'), new MouseEvent('click'));

    standIn('/library/photos');

    expect(describeRows(component.rows)).toEqual([
      'v library',
      '  · music',
      '  v photos (current)',
      '    > 2023',
      '    > 2024',
      '    cover.jpg',
      '> workspace',
    ]);
  });

  it('asks the panel to navigate when a folder is clicked, and does not navigate itself', () => {
    standIn('/library/photos/2024');
    const navigatedTo: string[] = [];
    component.folderSelected.subscribe(path => navigatedTo.push(path));

    component.onFolderClick(folderRow('/library/music'));
    component.onFolderClick(folderRow('/library/photos/2024'));

    expect(navigatedTo).toEqual(['/library/music']);
    expect(folderRow('/library/photos/2024').isCurrent).toBeTrue();
  });

  it('expands a folder with the chevron without navigating or showing its files', () => {
    standIn('/library/photos/2024');
    const navigatedTo: string[] = [];
    component.folderSelected.subscribe(path => navigatedTo.push(path));

    component.onToggle(folderRow('/library/photos/2024/trip'), new MouseEvent('click'));

    expect(navigatedTo).toEqual([]);
    expect(folderRow('/library/photos/2024/trip').isExpanded).toBeTrue();
    expect(fileRow('c.jpg')).toBeUndefined();
  });

  it('closes the branch again and reports the folder when it cannot be read', () => {
    standIn('/library/photos/2024');
    const failures: string[] = [];
    component.loadFailed.subscribe(failure => failures.push(failure.path));

    component.onToggle(folderRow('/workspace'), new MouseEvent('click'));

    expect(failures).toEqual(['/workspace']);
    expect(folderRow('/workspace').isExpanded).toBeFalse();
  });

  it('still shows the way down to a folder a cached listing has not heard of', () => {
    standIn('/library/photos/2024');
    // Created in the other pane after 2024 was read, then reached by the path bar.
    disk['/library/photos/2024/new'] = folder('/library/photos/2024/new', '/library/photos/2024', [], ['d.jpg']);

    try {
      standIn('/library/photos/2024/new');

      expect(describeRows(component.rows)).toEqual([
        'v library',
        '  > music',
        '  v photos',
        '    > 2023',
        '    v 2024',
        '      v new (current)',
        '        d.jpg',
        '      > trip',
        '> workspace',
      ]);
    } finally {
      delete (disk as Record<string, Folder | undefined>)['/library/photos/2024/new'];
    }
  });

  it('sends one request for a folder toggled again while it is still loading', () => {
    const pending = new Subject<Folder>();
    const requested: string[] = [];
    component = new FileTreeComponent({
      getFolder: (path: string) => {
        requested.push(path);

        return path === '/workspace' ? pending : of(clone(disk[path]));
      },
    } as unknown as FileService, { nativeElement: document.createElement('div') } as never);
    component.roots = ['/library', '/workspace'];
    standIn('/library/photos/2024');
    requested.length = 0;

    component.onToggle(folderRow('/workspace'), new MouseEvent('click'));
    component.onToggle(folderRow('/workspace'), new MouseEvent('click'));
    component.onToggle(folderRow('/workspace'), new MouseEvent('click'));
    pending.next(folder('/workspace', null, ['/workspace/out'], []));

    expect(requested).toEqual(['/workspace']);
    expect(folderRow('/workspace').isExpanded).toBeTrue();
    expect(folderRow('/workspace/out')).toBeDefined();
  });

  it('shows a folder as open while it loads, so a second click closes it', () => {
    const pending = new Subject<Folder>();
    const requested: string[] = [];
    component = new FileTreeComponent({
      getFolder: (path: string) => {
        requested.push(path);

        return path === '/workspace' ? pending : of(clone(disk[path]));
      },
    } as unknown as FileService, { nativeElement: document.createElement('div') } as never);
    component.roots = ['/library', '/workspace'];
    standIn('/library/photos/2024');
    requested.length = 0;

    component.onToggle(folderRow('/workspace'), new MouseEvent('click'));
    expect(folderRow('/workspace')).toEqual(jasmine.objectContaining({ isExpanded: true, isLoading: true }));

    component.onToggle(folderRow('/workspace'), new MouseEvent('click'));
    pending.next(folder('/workspace', null, ['/workspace/out'], []));

    expect(requested).toEqual(['/workspace']);
    expect(folderRow('/workspace').isExpanded).toBeFalse();
  });

  it('lists a Windows drive once, whatever case its path was typed in', () => {
    // The server keeps the case a path was typed in, so "c:\\users" climbs to
    // "c:\\" while the panel's root is "C:\\" - the same drive.
    const drive: Folder = { ...folder('c:\\', null, [], []), name: 'c:\\' };
    const users: Folder = {
      ...folder('c:\\users', null, [], ['notes.txt']),
      name: 'users',
      hasParent: true,
      parentFolderPath: 'c:\\',
    };
    drive.childFolders = [{ ...users, files: [], childFolders: [] }];

    component = new FileTreeComponent({
      getFolder: (path: string) => of(clone(path === 'c:\\' ? drive : users)),
    } as unknown as FileService, { nativeElement: document.createElement('div') } as never);
    component.roots = ['C:\\', 'D:\\'];
    component.folder = clone(users);
    component.folderData = listingRows(component.folder);
    component.ngOnChanges({
      folder: new SimpleChange(null, component.folder, false),
      folderData: new SimpleChange(null, component.folderData, false),
    });

    const topLevel = component.rows.filter(row => row.depth === 0).map(row => (row as FolderTreeRow).path);

    expect(topLevel).toEqual(['c:\\', 'D:\\']);
  });

  it('tops out at the last ancestor it could read', () => {
    delete (disk as Record<string, Folder | undefined>)['/library'];

    try {
      standIn('/library/photos/2024');

      expect(component.rows[0]).toEqual(jasmine.objectContaining({ kind: 'folder', path: '/library/photos', depth: 0 }));
    } finally {
      disk['/library'] = folder('/library', null, ['/library/photos', '/library/music'], ['readme.txt']);
    }
  });

  describe('selection', () => {
    let selections: string[][];

    beforeEach(() => {
      selections = [];
      component.selectionChanged.subscribe(items => selections.push(items.map(item => item.name + item.fileExtension)));
      standIn('/library/photos/2024');
    });

    it('selects one file on a plain click', () => {
      component.onFileClick(fileRow('a.jpg'), new MouseEvent('click'));
      component.onFileClick(fileRow('b.jpg'), new MouseEvent('click'));

      expect(selections[selections.length - 1]).toEqual(['b.jpg']);
      expect(fileRow('a.jpg').isSelected).toBeFalse();
    });

    it('adds and removes with Ctrl+click, and takes a range with Shift+click', () => {
      component.onFileClick(fileRow('a.jpg'), new MouseEvent('click'));
      component.onFileClick(fileRow('b.jpg'), new MouseEvent('click', { ctrlKey: true }));
      expect(selections[selections.length - 1]).toEqual(['a.jpg', 'b.jpg']);

      component.onFileClick(fileRow('a.jpg'), new MouseEvent('click', { ctrlKey: true }));
      expect(selections[selections.length - 1]).toEqual(['b.jpg']);

      component.onFileClick(fileRow('b.jpg'), new MouseEvent('click', { shiftKey: true }));
      expect(selections[selections.length - 1]).toEqual(['a.jpg', 'b.jpg']);
    });

    it('drops the selection when a folder above the files is collapsed', () => {
      component.onFileClick(fileRow('a.jpg'), new MouseEvent('click'));

      component.onToggle(folderRow('/library/photos'), new MouseEvent('click'));

      expect(selections[selections.length - 1]).toEqual([]);
    });

    it('keeps the selection when an unrelated folder is collapsed', () => {
      component.onFileClick(fileRow('a.jpg'), new MouseEvent('click'));
      const emittedBefore = selections.length;

      component.onToggle(folderRow('/library/music'), new MouseEvent('click'));
      component.onToggle(folderRow('/library/music'), new MouseEvent('click'));

      expect(selections.length).toBe(emittedBefore);
      expect(fileRow('a.jpg').isSelected).toBeTrue();
    });

    it('drops the selection when the panel re-reads the folder, as the panel does', () => {
      component.onFileClick(fileRow('a.jpg'), new MouseEvent('click'));

      standIn('/library/photos/2024');

      expect(fileRow('a.jpg').isSelected).toBeFalse();
    });
  });
});

function folder(fullPath: string, parentFolderPath: string | null, childPaths: string[], fileNames: string[]): Folder {
  return {
    ...entry(fullPath, parentFolderPath),
    childFolders: childPaths.map(childPath => ({ ...entry(childPath, fullPath), childFolders: [], files: [] })),
    files: fileNames.map(fileName => {
      const dot = fileName.lastIndexOf('.');

      return {
        ...entry(`${fullPath}/${fileName}`, fullPath),
        name: fileName.substring(0, dot),
        fileExtension: fileName.substring(dot),
      };
    }),
  };
}

function entry(fullPath: string, parentFolderPath: string | null) {
  return {
    id: '',
    name: fullPath.substring(fullPath.lastIndexOf('/') + 1),
    sha256Hash: '',
    createdAt: '',
    updatedAt: '',
    isHidden: false,
    fullPath,
    hasParent: parentFolderPath !== null,
    parentFolderPath: parentFolderPath ?? '',
  };
}

/** What the panel's listing holds: the files as rows, flagged isFile. */
function listingRows(listing: Folder): FsItemUi[] {
  return listing.files.map(file => ({ ...file, isFile: true }));
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}
