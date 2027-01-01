import { cleanTempStorage } from "../../services/archive/cleanTemp";
import { cleanupUrlTemp } from "../../services/urlImport";
import {
    diag,
    diagRun,
    diagStage,
    diagStageEnd,
    diagRunEnd,
    swallow,
} from "../../services/diag";
import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import PropTypes from "prop-types";
import { useSelector } from "react-redux";
import {
    matchPath,
    Navigate,
    useLocation,
    useNavigate,
} from "react-router-dom";

import {
    Alert,
    Box,
    Breadcrumbs,
    Button,
    Chip,
    Drawer,
    Divider,
    Fab,
    IconButton,
    Link,
    Menu,
    MenuItem,
    Snackbar,
    Stack,
    ToggleButton,
    ToggleButtonGroup,
    Tooltip,
    Typography,
    useMediaQuery,
} from "@mui/material";
import { useTheme } from "@mui/material/styles";
import CheckIcon from "@mui/icons-material/Check";
import ArrowUpwardIcon from "@mui/icons-material/ArrowUpward";
import ArrowDownwardIcon from "@mui/icons-material/ArrowDownward";
import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import ArrowDropDownIcon from "@mui/icons-material/ArrowDropDown";
import ViewListIcon from "@mui/icons-material/ViewList";
import GridViewIcon from "@mui/icons-material/GridView";
import InfoOutlinedIcon from "@mui/icons-material/InfoOutlined";
import VisibilityOutlinedIcon from "@mui/icons-material/VisibilityOutlined";
import CloseIcon from "@mui/icons-material/Close";
import FileDownloadOutlinedIcon from "@mui/icons-material/FileDownloadOutlined";
import DriveFileMoveOutlinedIcon from "@mui/icons-material/DriveFileMoveOutlined";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import StarBorderIcon from "@mui/icons-material/StarBorder";
import RestoreFromTrashOutlinedIcon from "@mui/icons-material/RestoreFromTrashOutlined";
import DeleteForeverOutlinedIcon from "@mui/icons-material/DeleteForeverOutlined";
import MoreVertIcon from "@mui/icons-material/MoreVert";
import ReplayIcon from "@mui/icons-material/Replay";
import BuildIcon from "@mui/icons-material/Build";
import AddIcon from "@mui/icons-material/Add";
import CloudUploadOutlinedIcon from "@mui/icons-material/CloudUploadOutlined";
import FolderOpenOutlinedIcon from "@mui/icons-material/FolderOpenOutlined";

import { parseSort, nextSort } from "../../utils/sort";
import { canPreviewTrashed } from "../../utils/canPreviewTrashed";
import TopBar from "../../components/drive/TopBar";
import QuickSettings from "../../components/drive/QuickSettings";
import IngestDialog from "../../components/drive/IngestDialog";
import MigrateSharedDialog from "../../components/drive/MigrateSharedDialog";
import Sidebar, { NewMenu } from "../../components/drive/Sidebar";
import { ItemGrid, ItemList } from "../../components/drive/ItemViews";
import ItemMenu from "../../components/drive/ItemMenu";
import LabelPicker from "../../components/drive/LabelPicker";
import DetailsPanel from "../../components/drive/DetailsPanel";
import PreviewDialog from "../../components/drive/PreviewDialog";
import ShareDialog from "../../components/drive/ShareDialog";
import SharedLinksView from "../../components/drive/SharedLinksView";
import DropboxDialog from "../../components/drive/DropboxDialog";
import ResumeBanner from "../../components/drive/ResumeBanner";
import TransferPanel from "../../components/drive/TransferPanel";
import OversizeDialog from "../../components/drive/OversizeDialog";
import DuplicateDialog from "../../components/drive/DuplicateDialog";
import ExtractDialog from "../../components/drive/ExtractDialog";
import { MiniTaskStack } from "../../components/drive/MiniTask";
import FolderZipOutlinedIcon from "@mui/icons-material/FolderZipOutlined";
import DuplicateScanDialog from "../../components/drive/DuplicateScanDialog";
import { isArchiveFile } from "../../components/drive/fileTypes";
import {
    checkDuplicates,
    prepareDuplicateEntries,
} from "../../services/dedupe";
import { createHashIndex } from "../../services/hashIndex";
import { applyDuplicateDecisions } from "../../services/duplicateDecisions";
import ExternalPlayerDialog from "../../components/drive/ExternalPlayerDialog";
import useMarquee from "../../components/drive/useMarquee";
import {
    ConfirmDialog,
    MoveDialog,
    NameDialog,
    BackupDialog,
    PasswordDialog,
    RecoveryDialog,
    ScanDialog,
    UploadConflictDialog,
    UploadElsewhereDialog,
    UploadModeDialog,
} from "../../components/drive/Dialogs";
import {
    DRAG_TYPE,
    KIND_FILTERS,
    kindOf,
    previewKind,
} from "../../components/drive/fileTypes";
import { Store } from "../../redux/store";
import { activeEntry } from "../../redux/reducers/progressReducer";
import * as drive from "../../services/drive";
import { needsMigrationResume } from "../../services/migrateShared";
import { regenerateThumbnail } from "../../services/thumbnailOverride";
import { uploadScope, uploadScopeSignal } from "../../services/uploadLog";
import useDuplicateSchedule from "../../components/drive/DuplicateSchedule";
import { UPLOAD_OWNER } from "../../config/security";
import { FILE_ENCRYPTION } from "../../config/features";
import { enqueueReencrypt } from "../../services/reencryptQueue";
import { enqueueRepair } from "../../services/repairQueue";
import { canRepair } from "../../services/convert";
import { isEncrypted } from "../../services/fileCrypto";
import { startTreeBackup, stopTreeBackup } from "../../services/treeBackup";
import {
    accountName,
    hasRecovery,
    logout,
    logoutOthers,
    unlinkTelegram,
} from "../../services/account";
import { describeError } from "../../services/api";
import { importsBusy, startUpdate } from "../../services/dropboxImport";
import { urlImportsBusy } from "../../services/urlImportJobs";
import { startIngestWatcher } from "../../services/ingestInbox";
import {
    countForever,
    deleteForever,
    downloadMany,
    emptyTrash,
    readDrop,
    uploadEntries,
} from "../../utils/driveActions";
import { nameMatcher } from "../../utils/format";
import {
    waitForWrite,
    canKeepHandles,
    isAbort,
    pickFiles,
    pickFolder,
    scanProgress,
} from "../../utils/pickers";
import { isHidden, pathTo } from "../../utils/tree";
import {
    retryUpload,
    sealPieces,
    watchPieces,
    whenQueueBelow,
} from "../../utils/uploadQueue";

const trace = (fn) => {
    try {
        fn();
    } catch {
        // Diagnostics are optional.
    }
};

const VIEWS = {
    folder: {
        title: "Drive của tôi",
        empty: "Thả tệp vào đây hoặc dùng nút “Mới” để tải lên.",
    },
    recent: { title: "Gần đây", empty: "Chưa có tệp nào gần đây." },
    starred: {
        title: "Có gắn dấu sao",
        empty: "Gắn dấu sao cho những mục bạn muốn tìm nhanh.",
    },
    // the page's title is the label's own name
    label: {
        title: "Nhãn",
        empty: "Chưa có thư mục hay tệp nào mang nhãn này.",
    },
    shares: { title: "Link chia sẻ", empty: "Chưa có link chia sẻ nào." },
    trash: { title: "Thùng rác", empty: "Thùng rác trống." },
    search: { title: "Kết quả tìm kiếm", empty: "Không có kết quả phù hợp." },
};

/** Where the linked copies live, so "Xoá hết" says what else goes. */
function linksText(links, byId) {
    if (!links?.length) return "";
    const lines = links.slice(0, 3).map((r) => {
        const folder = r.parent ? byId.get(r.parent)?.name : undefined;
        const trashed = isHidden(byId, r) ? " (thùng rác)" : "";
        return `• “${r.name}” trong “${folder ?? "Drive của tôi"}”${trashed}`;
    });
    if (links.length > 3) lines.push(`• và ${links.length - 3} bản khác`);
    return `\n\nCòn ${
        links.length
    } bản liên kết dùng chung dữ liệu:\n${lines.join(
        "\n",
    )}\n\n“Xoá hết” xoá luôn các bản này và dữ liệu trên Telegram. “Chỉ xoá mục đã chọn” giữ lại chúng.`;
}

function readPref(key, fallback) {
    try {
        return localStorage.getItem(key) ?? fallback;
    } catch {
        return fallback;
    }
}

function writePref(key, value) {
    try {
        localStorage.setItem(key, value);
    } catch {
        // a preference that does not stick is no reason to fail
    }
}

function useView() {
    const { pathname, search } = useLocation();
    const folder = matchPath("/folder/:id", pathname);
    if (folder) return { kind: "folder", folderId: folder.params.id };
    if (pathname === "/") return { kind: "folder", folderId: null };
    if (pathname === "/recent") return { kind: "recent" };
    if (pathname === "/starred") return { kind: "starred" };
    const label = matchPath("/label/:id", pathname);
    // /label/<id>,<id>: several labels at once, an item has to carry them all
    if (label)
        return {
            kind: "label",
            labelKey: label.params.id,
            labelIds: label.params.id.split(",").filter(Boolean),
        };
    if (pathname === "/shares") return { kind: "shares" };
    if (pathname === "/trash") return { kind: "trash" };
    if (pathname === "/search")
        return {
            kind: "search",
            query: new URLSearchParams(search).get("q") ?? "",
        };
    return { kind: "unknown" };
}

// one collator: localeCompare with a locale builds one per call, slow on big folders
const byName = new Intl.Collator("vi", { numeric: true });
// scroll position of each view, by its viewKey
const scrollMemo = new Map();

export default function DriveApp({ mode, onToggleMode }) {
    const navigate = useNavigate();
    const { pathname } = useLocation();
    const theme = useTheme();
    const desktop = useMediaQuery(theme.breakpoints.up("md"));
    const view = useView();
    const { records, byId, labelsById } = drive.useDrive();

    const [navOpen, setNavOpen] = useState(false);
    // where the "Gắn nhãn" box stands and which items it is for
    const [labelPicker, setLabelPicker] = useState(null);
    // bumped to have the resume banner look again
    const [resumeScan, setResumeScan] = useState(0);
    // the upload of picked or dropped files still scanning or asking
    const activeRun = useRef(null);
    const pendingLocate = useRef(null);
    // files whose names are taken where they go, waiting for an answer
    const [conflict, setConflict] = useState(null);
    const [duplicates, setDuplicates] = useState(null);
    const [extracting, setExtracting] = useState(null);
    const [duplicateScanOpen, setDuplicateScanOpen] = useState(false);
    const [extractMinimized, setExtractMinimized] = useState(false);
    const [scanMinimized, setScanMinimized] = useState(false);
    const duplicateSchedule = useDuplicateSchedule();
    const [elsewhere, setElsewhere] = useState(null);
    const [oversize, setOversize] = useState(null);
    const cutBusy = useRef(false);
    const reportCutBusy = useRef((busy) => {
        cutBusy.current = busy;
    }).current;
    // picked or dropped files still being read or checked (ScanDialog)
    const [scanning, setScanning] = useState(null);
    const [layout, setLayout] = useState(() =>
        readPref("cloudgram.layout", "list"),
    );
    const [sort, setSort] = useState(() =>
        parseSort(readPref("cloudgram.sort", null)),
    );
    const [sortMenu, setSortMenu] = useState(null);
    useEffect(() => { void cleanupUrlTemp(); }, []);
    useEffect(() => {
        writePref("cloudgram.sort", JSON.stringify(sort));
    }, [sort]);
    const [kindFilter, setKindFilter] = useState(null);
    const [selected, setSelected] = useState(() => new Set());
    const marquee = useMarquee(selected, setSelected);
    const [anchorIndex, setAnchorIndex] = useState(null);
    const [menu, setMenu] = useState(null);
    const [newMenu, setNewMenu] = useState(null);
    const [filterMenu, setFilterMenu] = useState(null);
    const [details, setDetails] = useState(false);
    const [preview, setPreview] = useState(null);
    const [dialog, setDialog] = useState(null);
    const [expanded, setExpanded] = useState(null);
    const [tasks, setTasks] = useState([]);
    const dropboxOpened = useRef(0);
    const dropboxTask = tasks.find((task) => task.key === "dropbox");
    const canInterruptWithoutScan = !(
        dialog ||
        expanded ||
        preview ||
        menu ||
        newMenu ||
        sortMenu ||
        filterMenu ||
        labelPicker ||
        conflict ||
        duplicates ||
        elsewhere ||
        (duplicateScanOpen && !scanMinimized) ||
        (extracting && !extractMinimized) ||
        navOpen
    );
    const canInterrupt = canInterruptWithoutScan && !scanning;
    const canInterruptRef = useRef(canInterrupt);
    canInterruptRef.current = canInterrupt;
    const canInterruptWithoutScanRef = useRef(canInterruptWithoutScan);
    canInterruptWithoutScanRef.current = canInterruptWithoutScan;
    function openTask(task, expand = true) {
        setTasks((current) =>
            current.some((item) => item.key === task.key)
                ? task.type === "dropbox"
                    ? current.map((item) =>
                          item.key === task.key ? task : item,
                      )
                    : current
                : [...current, task],
        );
        if (expand) setExpanded(task.key);
    }
    function minimizeTask() {
        setExpanded(null);
    }
    function closeTask(key) {
        setTasks((current) => current.filter((task) => task.key !== key));
        setExpanded((current) => (current === key ? null : current));
    }
    function showDropboxJob(job) {
        const folder = job?.parentID ? byId.get(job.parentID) : null;
        const targetFolder =
            folder?.type === "folder" && !isHidden(byId, folder)
                ? folder
                : null;
        openTask({
            key: "dropbox",
            type: "dropbox",
            update:
                job?.mode === "update"
                    ? { id: job.parentID, name: job.name, needsLink: false }
                    : undefined,
            target: job
                ? targetFolder?.id ?? null
                : dropboxTask?.target ?? null,
            targetName: job
                ? targetFolder
                    ? `“${targetFolder.name}”`
                    : "Drive của tôi"
                : dropboxTask?.targetName ?? "Drive của tôi",
        });
    }
    const [migrationResume, setMigrationResume] = useState(false);
    const [migrationScan, setMigrationScan] = useState(0);
    useEffect(() => {
        let active = true;
        needsMigrationResume()
            .then((needed) => {
                if (active) setMigrationResume(needed);
            })
            .catch(() => {});
        return () => {
            active = false;
        };
    }, [migrationScan]);
    const via = useSelector((state) => state.auth.via);
    const admin = useSelector((state) => state.auth.admin);
    const [busy, setBusy] = useState(false);
    const [thumbnailJobs, setThumbnailJobs] = useState(new Map());
    const [notice, setNotice] = useState(null);
    const [archiveTrashWarning, setArchiveTrashWarning] = useState(() => {
        const name = accountName();
        if (!name) return null;
        const key = `cloudgram:archive-trash-pending:${name}`;
        try {
            return sessionStorage.getItem(key) ? key : null;
        } catch {
            return null;
        }
    });
    useEffect(() => {
        if (notice)
            trace(() =>
                diag("ui.notice", { sev: notice.severity, kind: notice.kind }),
            );
    }, [notice]);
    const [writeWait, setWriteWait] = useState(null);
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            activeRun.current?.skipWrite?.();
        };
    }, []);
    const [dropping, setDropping] = useState(false);
    const dragDepth = useRef(0);
    const fileInput = useRef(null);
    const folderInput = useRef(null);

    const folderId = view.kind === "folder" ? view.folderId : null;
    const currentFolder = folderId ? byId.get(folderId) : null;
    const inTrash = view.kind === "trash";
    // uploads from Recent, Starred or search land in My Drive, like Drive does
    const uploadTarget = view.kind === "folder" ? folderId : null;

    // ----- what is on screen ------------------------------------------------------

    const items = useMemo(() => {
        let list;
        switch (view.kind) {
            case "folder":
                // with a type filter on, everything under this folder, not
                // only what sits directly in it
                list = kindFilter
                    ? records.filter((r) => {
                          if (isHidden(byId, r)) return false;
                          if (folderId === null) return true;
                          const seen = new Set();
                          for (
                              let p = r.parent;
                              p && !seen.has(p);
                              p = byId.get(p)?.parent
                          ) {
                              if (p === folderId) return true;
                              seen.add(p);
                          }
                          return false;
                      })
                    : records.filter(
                          (r) =>
                              (r.parent ?? null) === folderId && !r.trashedAt,
                      );
                break;
            case "recent":
                list = records
                    .filter((r) => r.type === "file" && !isHidden(byId, r))
                    .sort(
                        (a, b) =>
                            (b.modifiedAt ?? b.updatedAt ?? 0) -
                            (a.modifiedAt ?? a.updatedAt ?? 0),
                    )
                    .slice(0, 100);
                break;
            case "starred":
                list = records.filter((r) => r.starred && !isHidden(byId, r));
                break;
            case "label":
                list = records.filter(
                    (r) =>
                        view.labelKey
                            .split(",")
                            .filter(Boolean)
                            .every((id) => r.labels?.includes(id)) &&
                        !isHidden(byId, r),
                );
                break;
            case "trash":
                // only the top of each trashed subtree, like Drive
                list = records.filter(
                    (r) =>
                        r.trashedAt &&
                        !(r.parent && isHidden(byId, byId.get(r.parent))),
                );
                break;
            case "search": {
                const matches = nameMatcher(view.query);
                list = records.filter(
                    (r) => matches(r.name) && !isHidden(byId, r),
                );
                break;
            }
            default:
                list = [];
        }
        if (kindFilter) list = list.filter((r) => kindOf(r) === kindFilter);
        if (view.kind === "recent") return list;

        const dir = sort.dir === "asc" ? 1 : -1;
        const dateOf = (record) =>
            inTrash ? record.trashedAt : record.modifiedAt ?? record.updatedAt;
        return [...list].sort((a, b) => {
            // folders first, whatever the sort
            if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
            if (sort.key === "size")
                return ((a.size ?? 0) - (b.size ?? 0)) * dir;
            if (sort.key === "updatedAt")
                return ((dateOf(a) ?? 0) - (dateOf(b) ?? 0)) * dir;
            return byName.compare(a.name, b.name) * dir;
        });
    }, [
        records,
        byId,
        view.kind,
        view.query,
        view.labelKey,
        folderId,
        kindFilter,
        sort,
        inTrash,
    ]);

    const selectedItems = useMemo(
        () => items.filter((item) => selected.has(item.id)),
        [items, selected],
    );
    const previewable = useMemo(
        () =>
            items.filter(
                (item) =>
                    item.type === "file" &&
                    item.file_id != null &&
                    previewKind(item),
            ),
        [items],
    );

    // an account without a recovery code is one forgotten password from losing
    // its tree: ask for one as soon as the drive opens
    useEffect(() => {
        if (!hasRecovery())
            setDialog({
                type: via === "quick" ? "passwordRequired" : "recovery",
                missing: true,
            });
    }, [via]);

    useEffect(() => {
        let active = true;
        const stop = startIngestWatcher({
            onImported: (count, names) => {
                if (active)
                    setNotice({
                        kind: "ingestImported",
                        severity: "success",
                        text: `Đã nhập ${count} video từ chương trình ngoài vào thư mục 'Từ gateway'${
                            names.length === 1 ? `: ${names[0]}` : ""
                        }`,
                    });
            },
        });
        return () => {
            active = false;
            stop();
        };
    }, []);

    // the tree's plain copy in Telegram, every 30 minutes (services/treeBackup)
    useEffect(() => {
        startTreeBackup();
        return stopTreeBackup;
    }, []);

    // a different place starts with nothing selected
    useEffect(() => {
        const located = pendingLocate.current;
        setSelected(new Set(located?.path === pathname ? [located.id] : []));
        pendingLocate.current = null;
        setAnchorIndex(null);
        setKindFilter(null);
    }, [view.kind, folderId, view.query, view.labelKey, pathname]);

    // records can vanish under the selection (another delete, a sync)
    useEffect(() => {
        setSelected((current) => {
            const live = new Set([...current].filter((id) => byId.has(id)));
            return live.size === current.size ? current : live;
        });
    }, [byId]);

    // ----- leaving with unsaved work ---------------------------------------------------

    useEffect(() => {
        const onBeforeUnload = (event) => {
            // read when leaving rather than subscribed to: following every
            // upload's progress would render the whole drive with each one
            const uploading = Store.getState().progress.activeProgress.some(
                (p) => p.type === "UPLOADING" || p.type === "QUEUED",
            );
            if (
                drive.getSnapshot().dirty ||
                uploading ||
                importsBusy() ||
                urlImportsBusy() ||
                cutBusy.current
            ) {
                event.preventDefault();
                event.returnValue = "";
            }
        };
        window.addEventListener("beforeunload", onBeforeUnload);
        return () => window.removeEventListener("beforeunload", onBeforeUnload);
    }, []);

    // ----- selection --------------------------------------------------------------------

    const onSelect = useCallback(
        (event, item, index) => {
            if (event.shiftKey && anchorIndex !== null) {
                const [from, to] =
                    anchorIndex < index
                        ? [anchorIndex, index]
                        : [index, anchorIndex];
                setSelected(
                    new Set(items.slice(from, to + 1).map((i) => i.id)),
                );
                return;
            }
            if (event.ctrlKey || event.metaKey) {
                setSelected((current) => {
                    const next = new Set(current);
                    if (next.has(item.id)) next.delete(item.id);
                    else next.add(item.id);
                    return next;
                });
            } else {
                setSelected(new Set([item.id]));
            }
            setAnchorIndex(index);
        },
        [anchorIndex, items],
    );

    const open = useCallback(
        (item) => {
            if (!canPreviewTrashed(item, previewKind)) {
                setNotice({
                    kind: "openTrashed",
                    severity: "info",
                    text: "Khôi phục mục này để mở.",
                });
            } else if (item.type === "folder") {
                navigate(`/folder/${item.id}`);
            } else {
                setPreview(item);
            }
        },
        [navigate],
    );

    const onContextMenu = useCallback(
        (event, item, fromButton) => {
            const thumbnail = fromButton === "thumbnail";
            if (thumbnail || !selected.has(item.id)) {
                setSelected(new Set([item.id]));
                setAnchorIndex(items.indexOf(item));
            }
            const rect = fromButton
                ? event.currentTarget.getBoundingClientRect()
                : null;
            setMenu({
                top: rect ? rect.bottom : event.clientY,
                left: rect ? rect.left - 180 : event.clientX,
                // the menu acts on the selection, widened to the clicked item
                ids:
                    !thumbnail && selected.has(item.id)
                        ? [...selected]
                        : [item.id],
            });
        },
        [selected, items],
    );

    // ----- actions -----------------------------------------------------------------------

    const menuItems = menu
        ? menu.ids.map((id) => byId.get(id)).filter(Boolean)
        : [];
    // a boolean, so the page renders again only when the answer changes
    const canRetry = useSelector((state) =>
        menuItems.some(
            (item) =>
                item.file_id == null &&
                activeEntry(state, item.id)?.type === "ERROR",
        ),
    );

    async function run(label, fn) {
        setBusy(true);
        try {
            await fn();
        } catch (e) {
            console.log(e);
            setNotice({
                kind: "actionFailed",
                severity: "error",
                text: `${label}: ${describeError(e)}`,
            });
        }
        setBusy(false);
    }

    const thumbnailScope = uploadScope();
    async function rebuildThumbnail(record) {
        if (!record || thumbnailJobs.get(record.file_id) === thumbnailScope)
            return;
        const scope = thumbnailScope;
        setThumbnailJobs((now) => new Map(now).set(record.file_id, scope));
        try {
            await regenerateThumbnail(record, { scope });
            if (uploadScope() === scope)
                setNotice({
                    kind: "thumbnailCreated",
                    severity: "success",
                    text: "Đã tạo lại hình thu nhỏ",
                });
        } catch (error) {
            if (uploadScope() === scope && error.name !== "AbortError")
                setNotice({
                    kind: "thumbnailFailed",
                    severity: "error",
                    text: `Không tạo lại được hình thu nhỏ: ${error.message}`,
                });
        } finally {
            setThumbnailJobs((now) => {
                const next = new Map(now);
                if (next.get(record.file_id) === scope)
                    next.delete(record.file_id);
                return next;
            });
        }
    }

    function act(action, targets = selectedItems) {
        const ids = targets.map((t) => t.id);
        const single = targets.length === 1 ? targets[0] : null;
        switch (action) {
            case "open":
                if (single) open(single);
                break;
            case "download":
                downloadMany(targets);
                break;
            case "dropboxUpdate": {
                if (!single) break;
                const root = byId.get(single.dropbox?.root);
                const target = single.dropbox?.link
                    ? single
                    : root?.type === "folder" &&
                      !root.deleted &&
                      !isHidden(byId, root) &&
                      root.dropbox?.link
                    ? root
                    : single;
                const needsLink = !target.dropbox?.link;
                if (!needsLink) {
                    startUpdate(target.id);
                    minimizeTask();
                }
                dropboxOpened.current += 1;
                openTask(
                    {
                        key: "dropbox",
                        type: "dropbox",
                        update: { id: target.id, name: target.name, needsLink },
                    },
                    needsLink,
                );
                break;
            }
            case "extract":
                if (single && isArchiveFile(single)) {
                    if (extracting && extracting.id !== single.id)
                        setNotice({
                            kind: "dialogNotice",
                            severity: "info",
                            text: "Đang giải nén tệp khác. Đợi xong hoặc dừng tệp đó trước.",
                        });
                    else if (!extracting) setExtracting(single);
                }
                break;
            case "repair": {
                const repairIds = targets
                    .filter(canRepair)
                    .map((item) => item.id);
                if (repairIds.length)
                    setDialog({ type: "repair", ids: repairIds });
                else
                    setNotice({
                        kind: "noRepairableVideo",
                        severity: "info",
                        text: "Không có video nào sửa được",
                    });
                break;
            }
            case "reencrypt": {
                const legacyIds = targets
                    .filter(
                        (item) => item.type === "file" && !isEncrypted(item),
                    )
                    .map((item) => item.id);
                if (FILE_ENCRYPTION && legacyIds.length)
                    enqueueReencrypt(legacyIds);
                break;
            }
            case "thumbnail":
                rebuildThumbnail(single);
                break;
            case "retry":
                ids.forEach(retryUpload);
                break;
            case "share":
                if (single)
                    openTask({
                        key: `share:${single.id}`,
                        type: "share",
                        id: single.id,
                    });
                break;
            case "external":
                if (single)
                    openTask({
                        key: `external:${single.id}`,
                        type: "external",
                        item: single,
                    });
                break;
            case "rename":
                if (single) setDialog({ type: "rename", item: single });
                break;
            case "move":
                setDialog({ type: "move", items: targets });
                break;
            case "star":
            case "unstar":
                drive.setStarred(ids, action === "star");
                break;
            case "labels":
                // opens where the menu it came from stood
                setLabelPicker({
                    top: menu?.top ?? 120,
                    left: Math.max(8, menu?.left ?? 120),
                    ids,
                });
                break;
            case "locate":
                if (single) {
                    navigate(single.parent ? `/folder/${single.parent}` : "/");
                    setTimeout(() => setSelected(new Set([single.id])), 0);
                }
                break;
            case "details":
                setDetails(true);
                break;
            case "trash":
                drive.trash(ids);
                setSelected(new Set());
                setNotice({
                    kind: "trashed",
                    severity: "info",
                    text: `Đã chuyển ${targets.length} mục vào thùng rác.`,
                    undo: () => drive.restore(ids),
                });
                break;
            case "restore":
                drive.restore(ids);
                setSelected(new Set());
                setNotice({
                    kind: "restored",
                    severity: "success",
                    text: `Đã khôi phục ${targets.length} mục.`,
                });
                break;
            case "deleteForever":
                setDialog({ type: "forever", ids, ...countForever(ids) });
                break;
            default:
        }
    }

    async function confirmForever(withLinks) {
        await run("Xoá thất bại, chưa có gì bị xoá", async () => {
            if (dialog.all) await emptyTrash({ withLinks });
            else await deleteForever(dialog.ids, { withLinks });
            setSelected(new Set());
            setNotice({
                kind: "deleted",
                severity: "success",
                text: "Đã xoá vĩnh viễn.",
            });
        });
        setDialog(null);
    }

    function onDropOnFolder(target, event) {
        const ids = JSON.parse(event.dataTransfer.getData(DRAG_TYPE) || "[]");
        if (!ids.length) return;
        if (target === "/trash") {
            act("trash", ids.map((id) => byId.get(id)).filter(Boolean));
            return;
        }
        const destination = target === "/" ? null : target;
        const moved = drive.move(ids, destination);
        if (moved.length) {
            const name = destination
                ? byId.get(destination)?.name
                : "Drive của tôi";
            setNotice({
                kind: "moved",
                severity: "success",
                text: `Đã chuyển ${moved.length} mục vào “${name}”.`,
            });
        }
    }

    function onDragStartItem(event, item) {
        const ids = selected.has(item.id) ? [...selected] : [item.id];
        if (!selected.has(item.id)) setSelected(new Set([item.id]));
        event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
        event.dataTransfer.effectAllowed = "move";
    }

    // ----- uploads ---------------------------------------------------------------------------

    // what Telegram would send as a photo or a playable video
    const isMedia = (entry) =>
        /^image\/(jpeg|png)$|^video\/(mp4|quicktime|x-m4v)$/.test(
            (entry instanceof File ? entry : entry.file).type,
        );

    /**
     * One upload of picked or dropped files. A big folder arrives in batches
     * while it is still being read (scanProgress), so uploading starts after
     * the first batch of files instead of after the last. The questions, send
     * as media and what to do with names already taken, are asked once and
     * the answer kept for every batch after.
     */
    function newRun() {
        let diagId;
        let diagStarted;
        trace(() => {
            diagId = diagRun();
            diagStarted = Date.now();
        });
        return {
            diagId,
            diagStarted,
            // fixed now; the user may browse away meanwhile
            target: uploadTarget,
            scope: uploadScope(),
            controller: new AbortController(),
            found: 0,
            media: 0,
            // the whole folder is read, so `found` and `media` are final
            scanned: false,
            asMedia: undefined,
            removeOriginal: false,
            choice: undefined,
            link: undefined,
            stopped: false,
            stop: null,
            counts: {
                queued: 0,
                resumed: 0,
                replaced: 0,
                renamed: 0,
                linked: 0,
                skipped: 0,
            },
            // batches go one after another, so folders made by one are found
            // by the next
            chain: Promise.resolve(),
        };
    }

    function stopRun(run) {
        run.stopped = true;
        run.controller.abort();
        run.skipWrite?.();
        run.stop?.();
    }

    function addBatch(run, entries) {
        run.found += entries.length;
        run.media += entries.filter(isMedia).length;
        run.chain = run.chain
            .then(() => sendBatch(run, entries))
            .catch((err) => {
                if (err.name === "AbortError" && run.stopped) return;
                stopRun(run);
                endRun(run);
                setNotice({
                    kind: "uploadFailed",
                    severity: "error",
                    text: describeError(err),
                });
            });
    }

    // a run stopped partway still says what its earlier batches queued
    function stopAndReport(run) {
        if (run.stopped) return;
        trace(() => {
            run.diagReason = "cancel";
        });
        run.cancelled = true;
        run.reason ??= "Đã huỷ phần tải lên còn lại.";
        stopRun(run);
        finishRun(run);
    }

    async function sendBatch(run, entries) {
        if (run.stopped) return;
        entries = entries.map((entry) =>
            entry.file ? entry : { file: entry },
        );
        // the rest of the scan goes on out of the way of the uploads
        setScanning((now) =>
            now?.phase === "reading" ? { ...now, phase: "background" } : now,
        );
        // only files picked with a handle (Chrome, Edge) can be deleted after
        const removable = entries.some((entry) => entry.handle);
        if (run.asMedia === undefined && (entries.some(isMedia) || removable)) {
            const modeStarted = Date.now();
            trace(() =>
                diag("upload.mode.open", {
                    run: run.diagId,
                    total: run.found,
                    media: run.media,
                    removable,
                    fsa: canKeepHandles,
                }),
            );
            trace(() => {
                run.diagStage = "modeDialog";
                diagStage(run.diagId, "modeDialog");
            });
            const answer = await new Promise((resolve) =>
                setDialog({
                    type: "uploadMode",
                    // while the folder is still read the counts are not
                    // final, so the dialog leaves them out
                    total: run.scanned ? run.found : null,
                    mediaCount: run.scanned ? run.media : null,
                    hasMedia: entries.some(isMedia),
                    removable,
                    resolve,
                }),
            );
            trace(() =>
                diag("upload.mode.answer", {
                    run: run.diagId,
                    answer: answer == null ? "cancel" : "start",
                    asMedia: Boolean(answer?.asMedia),
                    removeOriginal: Boolean(answer?.removeOriginal),
                    ms: Date.now() - modeStarted,
                }),
            );
            trace(() => {
                if (run.diagStage === "modeDialog") diagStageEnd(run.diagId);
            });
            if (answer == null) {
                stopAndReport(run);
                return;
            }
            // "Dừng" may have been clicked while the question was open
            if (run.stopped) return;
            run.asMedia = answer.asMedia;
            run.removeOriginal = answer.removeOriginal;
        }
        // the first batch is still inside the click; a later one with roots
        // of its own is refused without it, and its files stay
        if (run.removeOriginal) {
            const skip = new Promise((resolve) => {
                run.skipWrite = resolve;
            });
            let allowed;
            trace(() => diagStage(run.diagId, "perm"));
            try {
                const roots = [
                    ...new Set(
                        entries
                            .map((entry) => entry.handle?.root)
                            .filter(Boolean),
                    ),
                ];
                const permissions = await Promise.all(
                    roots.map((root) =>
                        root
                            .queryPermission({ mode: "readwrite" })
                            .catch(swallow("driveApp.permission", null)),
                    ),
                );
                if (run.stopped || !mounted.current) return;
                if (
                    !run.permissionDenied &&
                    permissions.every((permission) => permission === "granted")
                )
                    allowed = true;
                else {
                    if (!run.permissionDenied)
                        setWriteWait({ run, skip: run.skipWrite });
                    allowed = await waitForWrite(
                        entries,
                        run,
                        skip,
                        run.permissionDenied,
                    );
                }
            } finally {
                trace(() => diagStageEnd(run.diagId));
                if (mounted.current)
                    setWriteWait((current) =>
                        current?.run === run ? null : current,
                    );
                run.skipWrite = null;
            }
            if (run.stopped) return;
            if (!allowed && run.writeDenied) run.permissionDenied = true;
        }
        if (
            UPLOAD_OWNER &&
            (run.scope === null || run.scope !== uploadScope())
        ) {
            trace(() => {
                run.diagReason = "scope";
            });
            trace(() =>
                diag("upload.entries.stop", {
                    run: run.diagId,
                    reason: "scope",
                }),
            );
            run.reason ??= "Tài khoản đã thay đổi; không thể bắt đầu tải lên.";
            return;
        }
        const signal = run.controller.signal;
        const ownerSignal = uploadScopeSignal(run.scope);
        const abortOwner = () => stopAndReport(run);
        ownerSignal.addEventListener("abort", abortOwner, { once: true });
        if (ownerSignal.aborted) abortOwner();
        if (signal.aborted) return;
        try {
            const index = createHashIndex({
                getSnapshot: drive.getSnapshot,
                getScope: uploadScope,
            });
            setScanning((now) => ({
                ...(now ?? {
                    files: run.found,
                    bytes: 0,
                    cancel: () => stopAndReport(run),
                }),
                phase: "background",
                checking: true,
            }));
            const results = await checkDuplicates(
                entries.map((entry) => entry.file),
                {
                    index,
                    signal,
                    onProgress: (file, fraction) =>
                        setScanning(
                            (now) =>
                                now && {
                                    ...now,
                                    hashName: file.name,
                                    hashProgress: fraction,
                                },
                        ),
                },
            );
            if (signal.aborted || ownerSignal.aborted) return;
            const prepared = prepareDuplicateEntries(entries, results);
            entries = prepared.entries;
            const { confirmed, batchOnly } = prepared;
            const candidates = results.filter(
                (result) => result.status === "candidate",
            ).length;
            if (candidates || batchOnly)
                setNotice({
                    kind: "duplicateCandidates",
                    severity: "info",
                    text: `${candidates} tệp cùng kích thước với tệp cũ chưa xác minh; ${batchOnly} tệp trùng trong lô vẫn được tải lên để tránh mất bản sao.`,
                });
            if (confirmed.length) {
                const decisions = await new Promise((resolve) => {
                    let finished = false;
                    const finish = (answer) => {
                        if (finished) return;
                        finished = true;
                        signal.removeEventListener("abort", cancel);
                        setDuplicates(null);
                        resolve(answer);
                    };
                    const cancel = () => finish(null);
                    signal.addEventListener("abort", cancel, { once: true });
                    if (signal.aborted) cancel();
                    else setDuplicates({ items: confirmed, resolve: finish });
                });
                if (!decisions || signal.aborted || ownerSignal.aborted) {
                    if (!run.stopped) stopAndReport(run);
                    return;
                }
                const selected = applyDuplicateDecisions(
                    confirmed.map((item) => item.entry),
                    decisions,
                );
                const replacements = new Map(
                    confirmed.map((item, i) => [
                        item.entry,
                        decisions[i].action === "skip"
                            ? null
                            : { ...selected.shift(), duplicateUpload: true },
                    ]),
                );
                run.counts.skipped += decisions.filter(
                    (decision) => decision.action === "skip",
                ).length;
                entries = entries.flatMap((entry) =>
                    replacements.has(entry)
                        ? replacements.get(entry)
                            ? [replacements.get(entry)]
                            : []
                        : [entry],
                );
            }
            if (signal.aborted || ownerSignal.aborted || !entries.length)
                return;
            setScanning((now) => now && { ...now, checking: false });
            const counts = await uploadEntries(entries, run.target, {
                signal,
                ownerSignal,
                run,
                asMedia: run.asMedia ?? false,
                removeOriginal: run.removeOriginal,
                group: run.group,
                onConflict: async (list) => {
                    if (run.choice) return run.choice;
                    const choice = await new Promise((resolve) =>
                        setConflict({ list, resolve }),
                    );
                    if (run.stopped) return "cancel";
                    run.choice = choice;
                    if (choice === "cancel") {
                        run.reason ??= "Đã huỷ tải lên.";
                        stopAndReport(run);
                    }
                    return choice;
                },
                // not waited for: the rest of the batch uploads meanwhile
                onTooBig: (files, limit) => {
                    setOversize((now) => ({
                        files: [...(now?.files ?? []), ...files],
                        limit,
                    }));
                    const expand = canInterruptWithoutScanRef.current;
                    openTask({ key: "oversize", type: "oversize" }, expand);
                },
                onElsewhere: async (found) => {
                    if (run.link) return run.link;
                    const link = await new Promise((resolve) =>
                        setElsewhere({ found, resolve }),
                    );
                    if (run.stopped) return "cancel";
                    run.link = link;
                    if (link === "cancel") {
                        run.reason ??= "Đã huỷ tải lên.";
                        stopAndReport(run);
                    }
                    return link;
                },
            });
            for (const key of Object.keys(run.counts))
                run.counts[key] += counts[key];
            if (counts.reason) {
                trace(() => {
                    run.diagReason ??=
                        counts.reason ===
                        "Không thể đưa một số tệp vào hàng tải lên."
                            ? "enqueueFailed"
                            : counts.reason ===
                              "Tài khoản đã thay đổi; không thể bắt đầu tải lên."
                            ? "scope"
                            : "cancel";
                });
                run.reason ??= counts.reason;
            }
        } finally {
            ownerSignal.removeEventListener("abort", abortOwner);
            setScanning((now) => now && { ...now, checking: false });
        }
    }

    /** The run no longer needs the scan dialog, nor holds back new ones. */
    function recordFinish(run, notice = "none", reason = "other") {
        if (run.diagFinished) return;
        run.diagFinished = true;
        trace(() =>
            diag("run.finish", {
                run: run.diagId,
                ...run.counts,
                ms: Date.now() - run.diagStarted,
                reason: run.diagReason ?? reason,
                notice,
            }),
        );
        trace(() => diagStageEnd(run.diagId));
        trace(() => diagRunEnd(run.diagId));
    }

    function endRun(run) {
        if (activeRun.current !== run) return;
        recordFinish(run);
        activeRun.current = null;
        setScanning(null);
    }

    function finishRun(run) {
        const { queued, resumed, replaced, renamed, linked, skipped } =
            run.counts;
        const { target } = run;
        const going = queued + replaced + renamed;
        const notice =
            !going && !resumed && !skipped && !linked
                ? run.found
                    ? "warning"
                    : "none"
                : target &&
                  !resumed &&
                  !skipped &&
                  !replaced &&
                  !renamed &&
                  !linked &&
                  !run.permissionDenied &&
                  !run.outsideFolder &&
                  !run.reason
                ? "none"
                : "info";
        recordFinish(run, notice, "none");
        endRun(run);
        // what the banner offered to resume may have just been picked up
        if (resumed || skipped) setResumeScan((n) => n + 1);
        if (!going && !resumed && !skipped && !linked) {
            if (run.found)
                setNotice({
                    kind: "nothingQueued",
                    severity: "warning",
                    text:
                        (run.reason ??
                            "Đã dừng tải lên; các tệp gốc được giữ nguyên.") +
                        (run.cancelled &&
                        run.reason !== "Đã huỷ phần tải lên còn lại."
                            ? " Đã huỷ phần tải lên còn lại."
                            : ""),
                });
            return;
        }
        if (
            target &&
            !resumed &&
            !skipped &&
            !replaced &&
            !renamed &&
            !linked &&
            !run.permissionDenied &&
            !run.outsideFolder &&
            !run.reason
        )
            return;
        const text = [
            going &&
                `đang tải ${going} tệp lên${target ? "" : " Drive của tôi"}`,
            replaced && `${replaced} tệp sẽ thay bản cũ`,
            renamed && `${renamed} tệp được đổi tên để giữ cả hai`,
            linked && `liên kết ${linked} tệp tới bản đã có`,
            resumed && `tải tiếp ${resumed} tệp đang dở`,
            skipped && `bỏ qua ${skipped} tệp`,
        ]
            .filter(Boolean)
            .join(", ");
        // nothing is sent for these, so "xoá sau khi tải lên" leaves them
        const untouched = run.removeOriginal ? linked + skipped : 0;
        setNotice({
            kind: "uploadStarted",
            severity: "info",
            text:
                `${text[0].toUpperCase()}${text.slice(1)}.` +
                (untouched
                    ? ` ${untouched} tệp bỏ qua hoặc liên kết không được tải lên, nên bản gốc trên máy được giữ nguyên.`
                    : "") +
                (run.permissionDenied
                    ? " Chưa được phép xoá; bản gốc được giữ nguyên."
                    : "") +
                (run.outsideFolder
                    ? ` ${run.outsideFolder} bản gốc ngoài thư mục đã chọn được giữ lại.`
                    : "") +
                (run.reason ? ` ${run.reason}` : "") +
                (run.cancelled && run.reason !== "Đã huỷ phần tải lên còn lại."
                    ? " Đã huỷ phần tải lên còn lại."
                    : ""),
        });
    }

    /**
     * A scan for files about to be read, reporting into the scan dialog and
     * handing what it finds to an upload run as it goes. show() opens the
     * dialog; until then the counts are kept quietly. finish() is for once
     * the walk is done, and does nothing after "Huỷ".
     */
    function newScan(via, nRoots) {
        const run = newRun();
        const started = Date.now();
        let files = 0;
        let lastProgress = 0;
        trace(() => diag("upload.start", { run: run.diagId, via, nRoots }));
        trace(() => {
            run.diagStage = "scan";
            diagStage(run.diagId, "scan");
        });
        activeRun.current = run;
        const scan = scanProgress(
            (seen) => {
                files = seen.files;
                trace(() => {
                    if (Date.now() - lastProgress >= 2000) {
                        lastProgress = Date.now();
                        diag("upload.scan.progress", {
                            run: run.diagId,
                            files,
                        });
                    }
                });
                setScanning((now) => (now ? { ...now, ...seen } : now));
            },
            (entries) => addBatch(run, entries),
            {
                gate: () =>
                    run.chain.then(() =>
                        run.stopped ? undefined : whenQueueBelow(50),
                    ),
            },
        );
        // stopping the run, e.g. "Huỷ tải lên" on a name conflict, also
        // stops reading the rest
        run.stop = () => scan.cancel();
        const cancel = () => stopAndReport(run);
        scan.show = () =>
            setScanning({ phase: "reading", files: 0, bytes: 0, cancel });
        // the walk may have finished just before the click reached it
        scan.finish = () => {
            trace(() =>
                diag("upload.scan.done", {
                    run: run.diagId,
                    files,
                    ms: Date.now() - started,
                }),
            );
            trace(() => {
                if (run.diagStage === "scan") diagStageEnd(run.diagId);
            });
            run.scanned = true;
            if (!run.stopped)
                run.chain.then(() => {
                    if (!run.stopped) finishRun(run);
                });
        };
        // what was handed over before the error keeps uploading; the rest
        // of the walk stops
        scan.fail = (err) => {
            trace(() =>
                diag("upload.scan.fail", {
                    run: run.diagId,
                    errName:
                        typeof err?.name === "string" &&
                        /^[A-Z][A-Za-z]{2,39}$/.test(err.name)
                            ? err.name
                            : "Error",
                }),
            );
            trace(() => {
                if (run.diagStage === "scan") diagStageEnd(run.diagId);
            });
            if (isAbort(err)) {
                if (run.found) stopAndReport(run);
                else endRun(run);
                return;
            }
            stopRun(run);
            run.chain.then(() => {
                endRun(run);
                setNotice({
                    kind: "scanFailed",
                    severity: "error",
                    text: describeError(err),
                });
            });
        };
        return scan;
    }

    // One upload at a time: a second one would share the scan note and the
    // questions with the first. Says so, and is false, while one runs.
    function canStartRun() {
        if (!activeRun.current) return true;
        setNotice({
            kind: "uploadBusy",
            severity: "warning",
            text: "Đang quét và đưa lên các tệp vừa chọn. Đợi xong rồi thêm tiếp nhé.",
        });
        return false;
    }

    /** Files that came all at once, from an <input>. */
    function startUpload(entries) {
        if (!entries.length || !canStartRun()) return;
        const run = newRun();
        trace(() =>
            diag("upload.start", {
                run: run.diagId,
                via: "input",
                nRoots: entries.length,
            }),
        );
        run.scanned = true;
        activeRun.current = run;
        for (let i = 0; i < entries.length; i += 200)
            addBatch(run, entries.slice(i, i + 200));
        run.chain.then(() => {
            if (!run.stopped) finishRun(run);
        });
    }

    /**
     * The pieces a file too big for Telegram was cut into, sent like picked
     * files into the folder it was meant for. When the original was to be
     * deleted after upload, that happens once every piece is in the vault
     * (watchPieces); the pieces themselves are plain files with no handle.
     * False when another upload is running (it says so).
     */
    function sendPieces(item, files) {
        if (!canStartRun()) return false;
        const run = newRun();
        trace(() =>
            diag("upload.start", {
                run: run.diagId,
                via: "pieces",
                nRoots: files.length,
            }),
        );
        run.target = item.parentID;
        // already asked when the big file was picked
        run.asMedia = item.asMedia;
        run.scanned = true;
        if (item.removeOriginal && item.handle && item.keptId)
            run.group = watchPieces({
                id: item.keptId,
                name: item.name,
                handle: item.handle,
                file: item.file,
                parent: item.parentID,
                pieces: files.map((f) => ({ name: f.name, size: f.size })),
            });
        activeRun.current = run;
        addBatch(
            run,
            files.map((file) => ({ file })),
        );
        run.chain.then(() => {
            if (!run.stopped) finishRun(run);
            // a piece skipped or renamed leaves the original where it is
            if (run.group)
                sealPieces(run.group, run.counts.queued + run.counts.replaced);
        });
        return true;
    }

    // Chrome and Edge get the File System Access pickers, whose handles let a
    // closed tab resume without picking again; others keep the <input>
    function openPicker(folder) {
        if (!canKeepHandles) {
            (folder ? folderInput : fileInput).current?.click();
            return;
        }
        if (!canStartRun()) return;
        const scan = newScan("picker", 0);
        (folder ? pickFolder : pickFiles)({ onPicked: scan.show, scan }).then(
            scan.finish,
            scan.fail,
        );
    }

    function onPickFiles(event) {
        startUpload(Array.from(event.target.files ?? []));
        event.target.value = "";
    }

    const attachFolderInput = useCallback((node) => {
        folderInput.current = node;
        // React has no prop for a directory picker and warns about the unknown
        // attribute, so set it on the node once the input mounts.
        if (node) {
            node.setAttribute("webkitdirectory", "");
            node.setAttribute("directory", "");
        }
    }, []);

    const externalDrag = (event) => event.dataTransfer.types.includes("Files");

    const dropHandlers = inTrash
        ? {}
        : {
              onDragEnter: (e) => {
                  if (!externalDrag(e)) return;
                  dragDepth.current += 1;
                  setDropping(true);
              },
              onDragLeave: (e) => {
                  if (!externalDrag(e)) return;
                  dragDepth.current -= 1;
                  if (dragDepth.current <= 0) setDropping(false);
              },
              onDragOver: (e) => {
                  if (externalDrag(e)) e.preventDefault();
              },
              onDrop: (e) => {
                  if (!externalDrag(e)) return;
                  e.preventDefault();
                  dragDepth.current = 0;
                  setDropping(false);
                  if (!canStartRun()) return;
                  const scan = newScan(
                      "drop",
                      e.dataTransfer.items?.length ?? 0,
                  );
                  scan.show();
                  readDrop(e.dataTransfer, scan).then(scan.finish, scan.fail);
              },
          };

    // ----- keyboard ----------------------------------------------------------------------------

    useEffect(() => {
        const onKey = (event) => {
            if (
                dialog ||
                expanded ||
                preview ||
                menu ||
                (extracting && !extractMinimized) ||
                (duplicateScanOpen && !scanMinimized)
            )
                return;
            const tag = event.target.tagName;
            if (tag === "INPUT" || tag === "TEXTAREA") return;
            if (
                (event.ctrlKey || event.metaKey) &&
                event.key.toLowerCase() === "a"
            ) {
                event.preventDefault();
                setSelected(new Set(items.map((i) => i.id)));
            } else if (event.key === "Escape") {
                setSelected(new Set());
            } else if (event.key === "Delete" && selectedItems.length) {
                act(inTrash ? "deleteForever" : "trash");
            } else if (
                event.key === "F2" &&
                selectedItems.length === 1 &&
                !inTrash
            ) {
                event.preventDefault();
                act("rename");
            } else if (event.key === "Enter" && selectedItems.length === 1) {
                open(selectedItems[0]);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    });

    // ----- account menu ---------------------------------------------------------------------------

    function onAccountAction(action) {
        if (action === "cleanTemp") {
            run("Không dọn được bộ nhớ tạm", async () => {
                const { removed, bytes } = await cleanTempStorage();
                setNotice({
                    kind: "tempCleaned",
                    severity: "success",
                    text: removed
                        ? `Đã dọn ${removed} mục tạm (${Math.ceil(
                              bytes / 1048576,
                          )} MB).`
                        : "Không có bộ nhớ tạm nào cần dọn.",
                });
            });
            return;
        }
        if (!admin && ["quick", "unlink", "backup"].includes(action)) return;
        if (
            via === "quick" &&
            ["quick", "unlink", "password", "recovery"].includes(action)
        ) {
            setDialog({ type: "passwordRequired" });
            return;
        }
        if (action === "quick") {
            setDialog({ type: "quick" });
            return;
        }
        if (action === "logout") logout();
        else if (action === "password") setDialog({ type: "password" });
        else if (action === "logoutOthers") {
            run("Không đăng xuất được", async () => {
                await logoutOthers();
                setNotice({
                    kind: "sessionsLoggedOut",
                    severity: "success",
                    text: "Đã đăng xuất khỏi các thiết bị khác.",
                });
            });
        } else if (action === "unlink") setDialog({ type: "unlink" });
        else if (action === "recovery") setDialog({ type: "recovery" });
        else if (action === "ingest") setDialog({ type: "ingest" });
        else if (action === "backup")
            openTask({ key: "backup", type: "backup" });
    }

    // a new folder or search starts again from the first page (ItemViews)
    const viewKey = `${view.kind}:${folderId}:${view.labelKey}:${
        view.query ?? ""
    }:${kindFilter}`;
    // each view keeps its scroll position: lifting a label filter lands back
    // where the list was, not at the top
    useLayoutEffect(() => {
        const el = marquee.ref.current;
        if (el) el.scrollTop = scrollMemo.get(viewKey) ?? 0;
    }, [viewKey]); // eslint-disable-line react-hooks/exhaustive-deps

    // ----- layout ----------------------------------------------------------------------------------

    if (view.kind === "unknown") return <Navigate to="/" replace />;
    // a label deleted while its page was open: carry on with the others
    if (view.kind === "label") {
        const alive = view.labelIds.filter((id) => labelsById.has(id));
        if (alive.length !== view.labelIds.length)
            return (
                <Navigate
                    to={alive.length ? `/label/${alive.join(",")}` : "/"}
                    replace
                />
            );
    }
    const viewTitle =
        view.kind === "label"
            ? view.labelIds.map((id) => labelsById.get(id).name).join(" + ")
            : VIEWS[view.kind].title;
    if (
        view.kind === "folder" &&
        folderId &&
        records.length &&
        !currentFolder
    ) {
        return <Navigate to="/" replace />;
    }

    const crumbs = view.kind === "folder" ? pathTo(byId, folderId) : [];
    const locationOf =
        view.kind === "folder" && !kindFilter
            ? undefined
            : (item) =>
                  item.parent
                      ? byId.get(item.parent)?.name ?? "—"
                      : "Drive của tôi";

    const openDropbox = () => {
        dropboxOpened.current += 1;
        openTask({
            key: "dropbox",
            type: "dropbox",
            target: uploadTarget,
            targetName: currentFolder
                ? `“${currentFolder.name}”`
                : "Drive của tôi",
        });
    };

    const sidebar = (
        <Sidebar
            onNewFolder={() => setDialog({ type: "newFolder" })}
            onUploadFiles={() => openPicker(false)}
            onUploadFolder={() => openPicker(true)}
            onImportDropbox={openDropbox}
            onFindDuplicates={() => {
                setNavOpen(false);
                setScanMinimized(false);
                setDuplicateScanOpen(true);
            }}
            onNavigate={() => setNavOpen(false)}
            onDropOn={onDropOnFolder}
        />
    );

    const listProps = {
        memoKey: viewKey,
        items,
        selected,
        sort,
        onSort:
            view.kind === "recent"
                ? undefined
                : (key) =>
                      setSort((s) => ({
                          key,
                          dir:
                              s.key === key && s.dir === "asc" ? "desc" : "asc",
                      })),
        locationOf,
        dateField: inTrash ? "trashedAt" : "updatedAt",
        onSelect,
        onOpen: open,
        onContextMenu,
        onDragStartItem: inTrash ? undefined : onDragStartItem,
        onDropOnFolder: inTrash ? undefined : onDropOnFolder,
    };

    return (
        <Box
            sx={{
                height: "100vh",
                display: "flex",
                flexDirection: "column",
                bgcolor: "background.default",
            }}
        >
            <MiniTaskStack />
            <TopBar
                onMenu={() => setNavOpen(true)}
                mode={mode}
                onToggleMode={onToggleMode}
                onAccountAction={onAccountAction}
            />
            <Box sx={{ flex: 1, display: "flex", minHeight: 0 }}>
                {desktop ? (
                    sidebar
                ) : (
                    <Drawer open={navOpen} onClose={() => setNavOpen(false)}>
                        <Box
                            sx={{
                                pt: 2,
                                height: "100%",
                                bgcolor: "background.default",
                            }}
                        >
                            {sidebar}
                        </Box>
                    </Drawer>
                )}
                <Box
                    {...dropHandlers}
                    onClick={() => setSelected(new Set())}
                    onContextMenu={(e) => {
                        if (inTrash || e.defaultPrevented) return;
                        e.preventDefault();
                        setNewMenu({ top: e.clientY, left: e.clientX });
                    }}
                    sx={{
                        flex: 1,
                        minWidth: 0,
                        bgcolor: "background.paper",
                        borderRadius: { md: 4 },
                        mr: { md: 2 },
                        mb: { md: 2 },
                        display: "flex",
                        flexDirection: "column",
                        position: "relative",
                        overflow: "hidden",
                    }}
                >
                    {view.kind === "shares" ? (
                        <SharedLinksView
                            records={records}
                            onNotice={(text) => setNotice({ text })}
                        />
                    ) : (
                        <>
                            {/* header: title or breadcrumbs, view switches */}
                            <Stack
                                direction="row"
                                alignItems="center"
                                spacing={1}
                                sx={{
                                    px: { xs: 2, md: 3 },
                                    pt: 2,
                                    pb: 1,
                                    minHeight: 64,
                                }}
                            >
                                <Box sx={{ flex: 1, minWidth: 0 }}>
                                    {view.kind === "folder" ? (
                                        <Breadcrumbs
                                            separator={<ChevronRightIcon />}
                                            maxItems={4}
                                            itemsAfterCollapse={2}
                                        >
                                            <FolderCrumb
                                                label="Drive của tôi"
                                                current={!folderId}
                                                onClick={() => navigate("/")}
                                                onDrop={(e) =>
                                                    onDropOnFolder("/", e)
                                                }
                                                onMenu={(e) =>
                                                    setNewMenu({
                                                        top: e.currentTarget.getBoundingClientRect()
                                                            .bottom,
                                                        left: e.currentTarget.getBoundingClientRect()
                                                            .left,
                                                    })
                                                }
                                            />
                                            {crumbs.map((folder, index) => (
                                                <FolderCrumb
                                                    key={folder.id}
                                                    label={folder.name}
                                                    current={
                                                        index ===
                                                        crumbs.length - 1
                                                    }
                                                    onClick={() =>
                                                        navigate(
                                                            `/folder/${folder.id}`,
                                                        )
                                                    }
                                                    onDrop={(e) =>
                                                        onDropOnFolder(
                                                            folder.id,
                                                            e,
                                                        )
                                                    }
                                                    onMenu={(e) =>
                                                        setNewMenu({
                                                            top: e.currentTarget.getBoundingClientRect()
                                                                .bottom,
                                                            left: e.currentTarget.getBoundingClientRect()
                                                                .left,
                                                        })
                                                    }
                                                />
                                            ))}
                                        </Breadcrumbs>
                                    ) : (
                                        <Typography
                                            variant="h5"
                                            component="h1"
                                            noWrap
                                            sx={{ fontWeight: 400 }}
                                        >
                                            {view.kind === "search"
                                                ? `Kết quả cho “${view.query}”`
                                                : viewTitle}
                                        </Typography>
                                    )}
                                </Box>
                                {layout === "grid" &&
                                    view.kind !== "recent" && (
                                        <Box
                                            sx={{
                                                display: "flex",
                                                alignItems: "center",
                                            }}
                                        >
                                            <Button
                                                size="small"
                                                aria-haspopup="menu"
                                                aria-expanded={Boolean(
                                                    sortMenu,
                                                )}
                                                onClick={(e) =>
                                                    setSortMenu(e.currentTarget)
                                                }
                                            >
                                                {sort.key === "name"
                                                    ? "Tên"
                                                    : sort.key === "updatedAt"
                                                    ? inTrash
                                                        ? "Ngày xoá"
                                                        : "Ngày sửa đổi"
                                                    : "Kích thước"}
                                            </Button>
                                            <IconButton
                                                size="small"
                                                aria-label={
                                                    sort.dir === "asc"
                                                        ? "Đổi sang giảm dần"
                                                        : "Đổi sang tăng dần"
                                                }
                                                onClick={() =>
                                                    setSort((s) =>
                                                        nextSort(
                                                            s,
                                                            "dir",
                                                            s.dir === "asc"
                                                                ? "desc"
                                                                : "asc",
                                                        ),
                                                    )
                                                }
                                            >
                                                {sort.dir === "asc" ? (
                                                    <ArrowUpwardIcon fontSize="small" />
                                                ) : (
                                                    <ArrowDownwardIcon fontSize="small" />
                                                )}
                                            </IconButton>
                                            <Menu
                                                anchorEl={sortMenu}
                                                open={Boolean(sortMenu)}
                                                onClose={() =>
                                                    setSortMenu(null)
                                                }
                                            >
                                                {[
                                                    ["name", "Tên"],
                                                    [
                                                        "updatedAt",
                                                        inTrash
                                                            ? "Ngày xoá"
                                                            : "Ngày sửa đổi",
                                                    ],
                                                    ["size", "Kích thước"],
                                                ].map(([value, label]) => (
                                                    <MenuItem
                                                        key={value}
                                                        onClick={() => {
                                                            setSort((s) =>
                                                                nextSort(
                                                                    s,
                                                                    "key",
                                                                    value,
                                                                ),
                                                            );
                                                            setSortMenu(null);
                                                        }}
                                                    >
                                                        <CheckIcon
                                                            fontSize="small"
                                                            sx={{
                                                                mr: 1,
                                                                visibility:
                                                                    sort.key ===
                                                                    value
                                                                        ? "visible"
                                                                        : "hidden",
                                                            }}
                                                        />
                                                        {label}
                                                    </MenuItem>
                                                ))}
                                                <Divider />
                                                {[
                                                    ["asc", "Tăng dần"],
                                                    ["desc", "Giảm dần"],
                                                ].map(([value, label]) => (
                                                    <MenuItem
                                                        key={value}
                                                        onClick={() => {
                                                            setSort((s) =>
                                                                nextSort(
                                                                    s,
                                                                    "dir",
                                                                    value,
                                                                ),
                                                            );
                                                            setSortMenu(null);
                                                        }}
                                                    >
                                                        <CheckIcon
                                                            fontSize="small"
                                                            sx={{
                                                                mr: 1,
                                                                visibility:
                                                                    sort.dir ===
                                                                    value
                                                                        ? "visible"
                                                                        : "hidden",
                                                            }}
                                                        />
                                                        {label}
                                                    </MenuItem>
                                                ))}
                                            </Menu>
                                        </Box>
                                    )}
                                <ToggleButtonGroup
                                    size="small"
                                    exclusive
                                    value={layout}
                                    onChange={(_, value) => {
                                        if (!value) return;
                                        setLayout(value);
                                        writePref("cloudgram.layout", value);
                                    }}
                                    sx={{
                                        "& .MuiToggleButton-root": {
                                            px: 1.5,
                                            borderRadius: 999,
                                        },
                                        "& .Mui-selected": {
                                            bgcolor:
                                                "action.selected !important",
                                        },
                                    }}
                                >
                                    <ToggleButton
                                        value="list"
                                        aria-label="Bố cục danh sách"
                                    >
                                        <ViewListIcon fontSize="small" />
                                    </ToggleButton>
                                    <ToggleButton
                                        value="grid"
                                        aria-label="Bố cục lưới"
                                    >
                                        <GridViewIcon fontSize="small" />
                                    </ToggleButton>
                                </ToggleButtonGroup>
                                <Tooltip title="Xem thông tin chi tiết">
                                    <IconButton
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setDetails(!details);
                                        }}
                                    >
                                        <InfoOutlinedIcon
                                            color={
                                                details ? "primary" : "inherit"
                                            }
                                        />
                                    </IconButton>
                                </Tooltip>
                            </Stack>

                            {/* filter chips, or the selection toolbar while something is selected */}
                            <Box
                                sx={{
                                    px: { xs: 2, md: 3 },
                                    pb: 1.5,
                                    minHeight: 48,
                                }}
                                onClick={(e) => e.stopPropagation()}
                            >
                                {selectedItems.length ? (
                                    <Stack
                                        direction="row"
                                        alignItems="center"
                                        spacing={0.5}
                                        sx={{
                                            bgcolor: (t) =>
                                                t.palette.mode === "light"
                                                    ? "#e9eef6"
                                                    : "#282a2c",
                                            borderRadius: 999,
                                            px: 1,
                                            height: 40,
                                        }}
                                    >
                                        <IconButton
                                            size="small"
                                            onClick={() =>
                                                setSelected(new Set())
                                            }
                                            aria-label="Bỏ chọn"
                                        >
                                            <CloseIcon fontSize="small" />
                                        </IconButton>
                                        <Typography
                                            variant="body2"
                                            sx={{ pr: 1 }}
                                        >
                                            Đã chọn {selectedItems.length}
                                        </Typography>
                                        {inTrash ? (
                                            <>
                                                {selectedItems.length === 1 &&
                                                    selectedItems[0]
                                                        .trashedAt &&
                                                    canPreviewTrashed(
                                                        selectedItems[0],
                                                        previewKind,
                                                    ) && (
                                                        <ToolbarButton
                                                            title="Xem trước"
                                                            icon={
                                                                <VisibilityOutlinedIcon fontSize="small" />
                                                            }
                                                            onClick={() =>
                                                                act("open")
                                                            }
                                                        />
                                                    )}
                                                <ToolbarButton
                                                    title="Khôi phục"
                                                    icon={
                                                        <RestoreFromTrashOutlinedIcon fontSize="small" />
                                                    }
                                                    onClick={() =>
                                                        act("restore")
                                                    }
                                                />
                                                <ToolbarButton
                                                    title="Xoá vĩnh viễn"
                                                    icon={
                                                        <DeleteForeverOutlinedIcon fontSize="small" />
                                                    }
                                                    onClick={() =>
                                                        act("deleteForever")
                                                    }
                                                />
                                            </>
                                        ) : (
                                            <>
                                                <ToolbarButton
                                                    title="Tải xuống"
                                                    icon={
                                                        <FileDownloadOutlinedIcon fontSize="small" />
                                                    }
                                                    disabled={
                                                        !selectedItems.some(
                                                            (i) =>
                                                                i.type ===
                                                                    "file" &&
                                                                i.file_id !=
                                                                    null,
                                                        )
                                                    }
                                                    onClick={() =>
                                                        act("download")
                                                    }
                                                />
                                                {selectedItems.length === 1 &&
                                                    isArchiveFile(
                                                        selectedItems[0],
                                                    ) && (
                                                        <ToolbarButton
                                                            title="Giải nén"
                                                            icon={
                                                                <FolderZipOutlinedIcon fontSize="small" />
                                                            }
                                                            onClick={() =>
                                                                act("extract")
                                                            }
                                                        />
                                                    )}
                                                {FILE_ENCRYPTION &&
                                                    selectedItems.some(
                                                        (item) =>
                                                            item.type ===
                                                                "file" &&
                                                            !isEncrypted(item),
                                                    ) && (
                                                        <ToolbarButton
                                                            title="Mã hoá lại"
                                                            icon={
                                                                <ReplayIcon fontSize="small" />
                                                            }
                                                            onClick={() =>
                                                                act("reencrypt")
                                                            }
                                                        />
                                                    )}
                                                <ToolbarButton
                                                    title="Sửa video"
                                                    icon={
                                                        <BuildIcon fontSize="small" />
                                                    }
                                                    disabled={
                                                        !selectedItems.some(
                                                            canRepair,
                                                        )
                                                    }
                                                    onClick={() =>
                                                        act("repair")
                                                    }
                                                />
                                                <ToolbarButton
                                                    title="Di chuyển"
                                                    icon={
                                                        <DriveFileMoveOutlinedIcon fontSize="small" />
                                                    }
                                                    onClick={() => act("move")}
                                                />
                                                <ToolbarButton
                                                    title={
                                                        selectedItems.every(
                                                            (i) => i.starred,
                                                        )
                                                            ? "Bỏ gắn dấu sao"
                                                            : "Gắn dấu sao"
                                                    }
                                                    icon={
                                                        <StarBorderIcon fontSize="small" />
                                                    }
                                                    onClick={() =>
                                                        act(
                                                            selectedItems.every(
                                                                (i) =>
                                                                    i.starred,
                                                            )
                                                                ? "unstar"
                                                                : "star",
                                                        )
                                                    }
                                                />
                                                <ToolbarButton
                                                    title="Chuyển vào thùng rác"
                                                    icon={
                                                        <DeleteOutlineIcon fontSize="small" />
                                                    }
                                                    onClick={() => act("trash")}
                                                />
                                                <ToolbarButton
                                                    title="Thao tác khác"
                                                    icon={
                                                        <MoreVertIcon fontSize="small" />
                                                    }
                                                    onClick={(e) => {
                                                        const rect =
                                                            e.currentTarget.getBoundingClientRect();
                                                        setMenu({
                                                            top: rect.bottom,
                                                            left: rect.left,
                                                            ids: selectedItems.map(
                                                                (i) => i.id,
                                                            ),
                                                        });
                                                    }}
                                                />
                                            </>
                                        )}
                                    </Stack>
                                ) : (
                                    <Stack
                                        direction="row"
                                        spacing={1}
                                        alignItems="center"
                                    >
                                        <Chip
                                            label={
                                                kindFilter
                                                    ? KIND_FILTERS.find(
                                                          (k) =>
                                                              k.kind ===
                                                              kindFilter,
                                                      )?.label
                                                    : "Loại"
                                            }
                                            onClick={(e) =>
                                                setFilterMenu(e.currentTarget)
                                            }
                                            onDelete={
                                                kindFilter
                                                    ? () => setKindFilter(null)
                                                    : undefined
                                            }
                                            deleteIcon={
                                                kindFilter ? undefined : (
                                                    <ArrowDropDownIcon />
                                                )
                                            }
                                            variant={
                                                kindFilter
                                                    ? "filled"
                                                    : "outlined"
                                            }
                                            color={
                                                kindFilter
                                                    ? "secondary"
                                                    : "default"
                                            }
                                            sx={{ borderRadius: 2 }}
                                        />
                                        {inTrash && items.length > 0 && (
                                            <>
                                                <Typography
                                                    variant="body2"
                                                    color="text.secondary"
                                                    sx={{
                                                        flex: 1,
                                                        display: {
                                                            xs: "none",
                                                            sm: "block",
                                                        },
                                                    }}
                                                >
                                                    Các mục trong thùng rác vẫn
                                                    còn trên Telegram cho tới
                                                    khi bị xoá vĩnh viễn.
                                                </Typography>
                                                <Button
                                                    onClick={() => {
                                                        const ids = records
                                                            .filter(
                                                                (r) =>
                                                                    r.trashedAt,
                                                            )
                                                            .map((r) => r.id);
                                                        setDialog({
                                                            type: "forever",
                                                            all: true,
                                                            ...countForever(
                                                                ids,
                                                            ),
                                                        });
                                                    }}
                                                >
                                                    Dọn sạch thùng rác
                                                </Button>
                                            </>
                                        )}
                                    </Stack>
                                )}
                            </Box>
                            {archiveTrashWarning && (
                                <Alert
                                    severity="warning"
                                    action={
                                        <Button
                                            color="inherit"
                                            onClick={() => {
                                                try {
                                                    sessionStorage.removeItem(
                                                        archiveTrashWarning,
                                                    );
                                                    setArchiveTrashWarning(
                                                        null,
                                                    );
                                                } catch {
                                                    // Keep the warning until acknowledgement can be saved.
                                                }
                                            }}
                                        >
                                            Đã hiểu
                                        </Button>
                                    }
                                >
                                    Lần giải nén trước bị ngắt khi đang chuyển
                                    ZIP gốc vào thùng rác. Hãy kiểm tra thư mục
                                    và thùng rác để biết ZIP hiện ở đâu; file
                                    chưa bị xoá vĩnh viễn.
                                </Alert>
                            )}

                            <ResumeBanner
                                key={resumeScan}
                                onNotice={(value) =>
                                    setNotice({
                                        ...value,
                                        kind: "resumeNotice",
                                    })
                                }
                            />

                            {/* the items */}
                            <Box
                                ref={marquee.ref}
                                onMouseDown={marquee.onMouseDown}
                                onScroll={(e) =>
                                    scrollMemo.set(
                                        viewKey,
                                        e.currentTarget.scrollTop,
                                    )
                                }
                                sx={{
                                    position: "relative",
                                    flex: 1,
                                    minHeight: 0,
                                    overflow: "auto",
                                    px: { xs: 1, md: 2 },
                                }}
                            >
                                {marquee.box && (
                                    <Box
                                        sx={{
                                            position: "absolute",
                                            ...marquee.box,
                                            border: 1,
                                            borderColor: "primary.main",
                                            bgcolor: "rgba(11,87,208,.12)",
                                            pointerEvents: "none",
                                            zIndex: 2,
                                        }}
                                    />
                                )}
                                {items.length ? (
                                    layout === "list" ? (
                                        <ItemList
                                            key={viewKey}
                                            {...listProps}
                                        />
                                    ) : (
                                        <Box sx={{ px: 1 }}>
                                            <ItemGrid
                                                key={viewKey}
                                                {...listProps}
                                            />
                                        </Box>
                                    )
                                ) : (
                                    <EmptyState
                                        view={view}
                                        title={viewTitle}
                                        onUpload={() => openPicker(false)}
                                    />
                                )}
                            </Box>

                            {dropping && (
                                <Box
                                    sx={{
                                        position: "absolute",
                                        inset: 0,
                                        border: 2,
                                        borderColor: "primary.main",
                                        borderRadius: { md: 4 },
                                        bgcolor: "rgba(11,87,208,.08)",
                                        pointerEvents: "none",
                                        display: "flex",
                                        alignItems: "flex-end",
                                        justifyContent: "center",
                                        pb: 6,
                                    }}
                                >
                                    <Stack
                                        direction="row"
                                        spacing={1.5}
                                        alignItems="center"
                                        sx={{
                                            bgcolor: "primary.main",
                                            color: "#fff",
                                            px: 3,
                                            py: 1.5,
                                            borderRadius: 999,
                                        }}
                                    >
                                        <CloudUploadOutlinedIcon />
                                        <Typography>
                                            Thả tệp để tải lên{" "}
                                            {currentFolder
                                                ? `“${currentFolder.name}”`
                                                : "Drive của tôi"}
                                        </Typography>
                                    </Stack>
                                </Box>
                            )}
                        </>
                    )}
                </Box>
                {details &&
                    (desktop ? (
                        <Box
                            sx={{
                                bgcolor: "background.paper",
                                borderRadius: 4,
                                mr: 2,
                                mb: 2,
                                overflow: "hidden",
                            }}
                        >
                            <DetailsPanel
                                items={selectedItems}
                                folderName={currentFolder?.name ?? viewTitle}
                                onClose={() => setDetails(false)}
                            />
                        </Box>
                    ) : (
                        <Drawer
                            anchor="bottom"
                            open
                            onClose={() => setDetails(false)}
                            PaperProps={{
                                sx: {
                                    height: "70vh",
                                    borderRadius: "16px 16px 0 0",
                                },
                            }}
                        >
                            <DetailsPanel
                                items={selectedItems}
                                folderName={currentFolder?.name ?? viewTitle}
                                onClose={() => setDetails(false)}
                            />
                        </Drawer>
                    ))}
            </Box>

            {!desktop && !inTrash && (
                <Fab
                    color="secondary"
                    sx={{
                        position: "fixed",
                        right: 16,
                        bottom: 24,
                        borderRadius: 4,
                        width: 56,
                        height: 56,
                    }}
                    onClick={(e) =>
                        setNewMenu({
                            top:
                                e.currentTarget.getBoundingClientRect().top -
                                140,
                            left:
                                e.currentTarget.getBoundingClientRect().left -
                                160,
                        })
                    }
                    aria-label="Mới"
                >
                    <AddIcon />
                </Fab>
            )}

            <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={onPickFiles}
            />
            <input
                ref={attachFolderInput}
                type="file"
                multiple
                hidden
                onChange={onPickFiles}
            />

            <NewMenu
                anchor={
                    newMenu
                        ? {
                              getBoundingClientRect: () =>
                                  DOMRect.fromRect({
                                      x: newMenu.left,
                                      y: newMenu.top,
                                      width: 0,
                                      height: 0,
                                  }),
                              nodeType: 1,
                          }
                        : null
                }
                onClose={() => setNewMenu(null)}
                onNewFolder={() => setDialog({ type: "newFolder" })}
                onUploadFiles={() => openPicker(false)}
                onUploadFolder={() => openPicker(true)}
                onImportDropbox={openDropbox}
            />

            <Menu
                anchorEl={filterMenu}
                open={Boolean(filterMenu)}
                onClose={() => setFilterMenu(null)}
            >
                {KIND_FILTERS.map((k) => (
                    <MenuItem
                        key={k.kind}
                        selected={kindFilter === k.kind}
                        onClick={() => {
                            setKindFilter(k.kind);
                            setFilterMenu(null);
                        }}
                    >
                        {k.label}
                    </MenuItem>
                ))}
            </Menu>

            <ConfirmDialog
                open={dialog?.type === "repair"}
                title="Sửa video"
                body="Sửa video sẽ tải video về, làm lại phần tiếng bị hỏng ngay trong trình duyệt rồi thay bản cũ trên Telegram. Video tối đa 1,5 GB."
                confirmLabel="Sửa video"
                onClose={() => setDialog(null)}
                onConfirm={() => {
                    enqueueRepair(dialog.ids);
                    setDialog(null);
                }}
            />
            <ItemMenu
                position={
                    menu
                        ? { top: menu.top, left: Math.max(8, menu.left) }
                        : null
                }
                items={menuItems}
                inTrash={inTrash}
                showLocate={view.kind !== "folder" && !inTrash}
                thumbnailBusy={menuItems.some(
                    (item) =>
                        thumbnailJobs.get(item.file_id) === thumbnailScope,
                )}
                canRetry={canRetry}
                onClose={() => setMenu(null)}
                onAction={(action) => act(action, menuItems)}
            />
            <LabelPicker
                position={
                    labelPicker
                        ? { top: labelPicker.top, left: labelPicker.left }
                        : null
                }
                ids={labelPicker?.ids}
                onClose={() => setLabelPicker(null)}
            />

            <NameDialog
                open={dialog?.type === "newFolder"}
                title="Thư mục mới"
                initial="Thư mục không có tiêu đề"
                confirmLabel="Tạo"
                onClose={() => setDialog(null)}
                onSubmit={(name) => {
                    drive.createFolder(name, uploadTarget);
                    setDialog(null);
                }}
            />
            <NameDialog
                open={dialog?.type === "rename"}
                title="Đổi tên"
                initial={dialog?.item?.name}
                onClose={() => setDialog(null)}
                onSubmit={(name) => {
                    drive.rename(dialog.item.id, name);
                    setDialog(null);
                }}
            />
            <MoveDialog
                open={dialog?.type === "move"}
                items={dialog?.items ?? []}
                onClose={() => setDialog(null)}
                onMove={(target) => {
                    const moved = drive.move(
                        dialog.items.map((i) => i.id),
                        target,
                    );
                    setDialog(null);
                    setNotice({
                        kind: "dialogMoved",
                        severity: "success",
                        text: `Đã di chuyển ${moved.length} mục.`,
                    });
                }}
            />
            <ConfirmDialog
                open={dialog?.type === "forever"}
                title={dialog?.all ? "Dọn sạch thùng rác?" : "Xoá vĩnh viễn?"}
                body={
                    dialog?.type === "forever"
                        ? `${dialog.files} tệp và ${
                              dialog.folders
                          } thư mục sẽ bị xoá khỏi Telegram Saved Messages. Không thể hoàn tác.${linksText(
                              dialog.links,
                              byId,
                          )}`
                        : ""
                }
                confirmLabel={
                    dialog?.links?.length ? "Xoá hết" : "Xoá vĩnh viễn"
                }
                secondaryLabel={
                    dialog?.links?.length ? "Chỉ xoá mục đã chọn" : undefined
                }
                danger
                busy={busy}
                onConfirm={() => confirmForever(true)}
                onSecondary={() => confirmForever(false)}
                onClose={() => setDialog(null)}
            />
            <ConfirmDialog
                open={dialog?.type === "unlink"}
                title="Huỷ liên kết Telegram?"
                body={
                    "Phiên Telegram sẽ bị đăng xuất trên mọi thiết bị và xoá khỏi máy chủ.\n" +
                    "Tệp và thư mục vẫn còn; đăng nhập lại đúng tài khoản Telegram đó để dùng tiếp."
                }
                confirmLabel="Huỷ liên kết"
                danger
                busy={busy}
                onConfirm={() =>
                    run("Không huỷ liên kết được", async () => {
                        try {
                            await unlinkTelegram();
                        } catch (e) {
                            if (
                                e.status === 403 &&
                                e.code === "password_required"
                            ) {
                                setDialog({ type: "passwordRequired" });
                                return;
                            }
                            throw e;
                        }
                        setDialog(null);
                    })
                }
                onClose={() => setDialog(null)}
            />
            <ConfirmDialog
                open={dialog?.type === "passwordRequired"}
                title="Cần đăng nhập bằng mật khẩu"
                body="Cần đăng nhập bằng mật khẩu để dùng chức năng này"
                confirmLabel="Đăng xuất và đăng nhập bằng mật khẩu"
                onConfirm={logout}
                onClose={() => setDialog(null)}
            />
            <QuickSettings
                open={dialog?.type === "quick"}
                onClose={() => setDialog(null)}
                onPasswordRequired={() =>
                    setDialog({ type: "passwordRequired" })
                }
                onMigrate={() => setDialog({ type: "migrateShared" })}
            />
            {(migrationResume || dialog?.type === "migrateShared") && (
                <MigrateSharedDialog
                    required={migrationResume}
                    onClose={() => {
                        setDialog(null);
                        setMigrationScan((value) => value + 1);
                    }}
                />
            )}
            <IngestDialog
                open={dialog?.type === "ingest"}
                onClose={() => setDialog(null)}
            />
            {tasks
                .filter((task) => task.type === "backup")
                .map((task) => (
                    <BackupDialog
                        key={task.key}
                        open={expanded === task.key}
                        onExpand={() => setExpanded(task.key)}
                        onMinimize={minimizeTask}
                        onClose={() => closeTask(task.key)}
                        onAttention={() => {
                            if (canInterrupt) setExpanded(task.key);
                        }}
                    />
                ))}
            <RecoveryDialog
                open={dialog?.type === "recovery"}
                onPasswordRequired={() =>
                    setDialog({ type: "passwordRequired" })
                }
                missing={Boolean(dialog?.missing)}
                username={accountName()}
                onClose={() => setDialog(null)}
            />
            <PasswordDialog
                open={dialog?.type === "password"}
                onPasswordRequired={() =>
                    setDialog({ type: "passwordRequired" })
                }
                onClose={() => setDialog(null)}
                onDone={() => {
                    setDialog(null);
                    setNotice({
                        kind: "passwordChanged",
                        severity: "success",
                        text: "Đã đổi mật khẩu.",
                    });
                }}
            />
            {tasks
                .filter((task) => task.type === "share")
                .map((task) => (
                    <ShareDialog
                        key={task.key}
                        open={expanded === task.key}
                        id={task.id}
                        onExpand={() => setExpanded(task.key)}
                        onMinimize={minimizeTask}
                        onClose={() => closeTask(task.key)}
                        onAttention={() => {
                            if (canInterrupt) setExpanded(task.key);
                        }}
                        onNotice={(text) =>
                            setNotice({
                                kind: "dialogNotice",
                                severity: "success",
                                text,
                            })
                        }
                    />
                ))}
            <DropboxDialog
                open={expanded === "dropbox"}
                target={dropboxTask?.target ?? null}
                targetName={dropboxTask?.targetName}
                update={dropboxTask?.update}
                opened={dropboxOpened.current}
                onMinimize={minimizeTask}
                onClose={() => closeTask("dropbox")}
                onExpand={showDropboxJob}
                onAttention={(job) => {
                    if (canInterrupt) showDropboxJob(job);
                }}
            />
            <UploadModeDialog
                open={dialog?.type === "uploadMode"}
                // null while the folder is still read: no count shown yet
                total={dialog?.total}
                mediaCount={dialog?.mediaCount}
                hasMedia={dialog?.hasMedia}
                removable={dialog?.removable}
                onClose={() => {
                    dialog?.resolve(null);
                    setDialog(null);
                }}
                onStart={(answer) => {
                    dialog.resolve(answer);
                    setDialog(null);
                }}
            />

            <ScanDialog scan={scanning} />
            {extracting && (
                <ExtractDialog
                    item={extracting}
                    minimized={extractMinimized}
                    onMinimizedChange={setExtractMinimized}
                    onAttention={() => {
                        if (canInterruptRef.current) setExtractMinimized(false);
                    }}
                    onClose={() => {
                        setExtracting(null);
                        setExtractMinimized(false);
                    }}
                    onDone={(name) =>
                        setNotice({
                            kind: "extractDone",
                            severity: "success",
                            text: `Đã giải nén xong ${name}`,
                        })
                    }
                />
            )}
            {duplicateScanOpen && (
                <DuplicateScanDialog
                    minimized={scanMinimized}
                    onMinimizedChange={setScanMinimized}
                    username={accountName()}
                    onTrashDuplicates={(ids, text) => {
                        drive.trash(ids);
                        let undone = false;
                        const undo = () => {
                            if (undone) return;
                            undone = true;
                            drive.restore(ids);
                        };
                        setNotice({
                            kind: "trashed",
                            severity: "info",
                            text,
                            undo,
                        });
                        return undo;
                    }}
                    scheduleControls={duplicateSchedule}
                    folderId={folderId}
                    folderName={currentFolder?.name ?? "Drive của tôi"}
                    onClose={() => {
                        setDuplicateScanOpen(false);
                        setScanMinimized(false);
                    }}
                    onOpen={(record) => {
                        setDuplicateScanOpen(false);
                        setScanMinimized(false);
                        const path = record.parent
                            ? `/folder/${record.parent}`
                            : "/";
                        if (path !== pathname) {
                            pendingLocate.current = { path, id: record.id };
                            navigate(path);
                        } else {
                            setKindFilter(null);
                            setSelected(new Set([record.id]));
                        }
                    }}
                />
            )}
            {duplicates && (
                <DuplicateDialog
                    items={duplicates.items}
                    onResolve={duplicates.resolve}
                    onCancel={() => duplicates.resolve(null)}
                />
            )}

            <UploadConflictDialog
                conflicts={conflict?.list}
                onChoose={(choice) => {
                    conflict?.resolve(choice);
                    setConflict(null);
                }}
            />

            {tasks
                .filter((task) => task.type === "external")
                .map((task) => (
                    <ExternalPlayerDialog
                        key={task.key}
                        item={task.item}
                        open={expanded === task.key}
                        onExpand={() => setExpanded(task.key)}
                        onMinimize={minimizeTask}
                        onClose={() => closeTask(task.key)}
                        onAttention={() => {
                            if (canInterrupt) setExpanded(task.key);
                        }}
                    />
                ))}

            {oversize && tasks.some((task) => task.key === "oversize") && (
                <OversizeDialog
                    files={oversize.files}
                    limit={oversize.limit}
                    open={expanded === "oversize"}
                    onExpand={() => setExpanded("oversize")}
                    onMinimize={minimizeTask}
                    onAttention={() => {
                        if (canInterrupt) setExpanded("oversize");
                    }}
                    onBusy={reportCutBusy}
                    canSend={() => !activeRun.current}
                    onSend={sendPieces}
                    onClose={() => {
                        setOversize(null);
                        closeTask("oversize");
                    }}
                />
            )}

            <UploadElsewhereDialog
                found={elsewhere?.found}
                onChoose={(choice) => {
                    elsewhere?.resolve(choice);
                    setElsewhere(null);
                }}
            />

            <PreviewDialog
                item={preview}
                siblings={previewable}
                onClose={() => setPreview(null)}
                onNavigate={setPreview}
                // from the bin there is nothing to star, share or bin again
                onAction={
                    inTrash
                        ? undefined
                        : (action, target) => act(action, [target])
                }
            />
            <TransferPanel />

            <Snackbar
                open={Boolean(writeWait)}
                anchorOrigin={{ vertical: "top", horizontal: "center" }}
            >
                <Alert
                    severity="info"
                    variant="filled"
                    action={
                        <Button
                            color="inherit"
                            size="small"
                            onClick={() => writeWait?.skip()}
                        >
                            Bỏ qua
                        </Button>
                    }
                >
                    Đang chờ Chrome cho phép xoá bản gốc. Hãy bấm Cho phép trong
                    hộp thoại của trình duyệt; bấm Bỏ qua để chỉ tải lên và giữ
                    bản gốc.
                </Alert>
            </Snackbar>

            <Snackbar
                open={Boolean(notice)}
                autoHideDuration={notice?.severity === "error" ? 10000 : 5000}
                onClose={(_, reason) =>
                    reason !== "clickaway" && setNotice(null)
                }
                anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
            >
                <Alert
                    severity={notice?.severity}
                    variant="filled"
                    onClose={() => setNotice(null)}
                    action={
                        notice?.undo ? (
                            <Button
                                color="inherit"
                                size="small"
                                onClick={() => {
                                    notice.undo();
                                    setNotice(null);
                                }}
                            >
                                Hoàn tác
                            </Button>
                        ) : undefined
                    }
                >
                    {notice?.text}
                </Alert>
            </Snackbar>
        </Box>
    );
}

DriveApp.propTypes = {
    mode: PropTypes.string,
    onToggleMode: PropTypes.func,
};

function ToolbarButton({ title, icon, onClick, disabled }) {
    return (
        <Tooltip title={title}>
            <span>
                <IconButton
                    size="small"
                    onClick={onClick}
                    disabled={disabled}
                    aria-label={title}
                >
                    {icon}
                </IconButton>
            </span>
        </Tooltip>
    );
}

ToolbarButton.propTypes = {
    title: PropTypes.string,
    icon: PropTypes.node,
    onClick: PropTypes.func,
    disabled: PropTypes.bool,
};

function FolderCrumb({ label, current, onClick, onDrop, onMenu }) {
    const [over, setOver] = useState(false);
    const dropProps = {
        onDragOver: (e) => {
            if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
            e.preventDefault();
            setOver(true);
        },
        onDragLeave: () => setOver(false),
        onDrop: (e) => {
            setOver(false);
            if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
            e.preventDefault();
            e.stopPropagation();
            onDrop(e);
        },
    };
    if (current) {
        return (
            <Button
                color="inherit"
                endIcon={<ArrowDropDownIcon />}
                onClick={(e) => {
                    e.stopPropagation();
                    onMenu(e);
                }}
                {...dropProps}
                sx={{
                    fontSize: 22,
                    fontWeight: 400,
                    px: 1.5,
                    ml: -1.5,
                    outline: over ? 2 : 0,
                    outlineColor: "primary.main",
                }}
            >
                {label}
            </Button>
        );
    }
    return (
        <Link
            component="button"
            underline="none"
            color="text.secondary"
            onClick={(e) => {
                e.stopPropagation();
                onClick();
            }}
            {...dropProps}
            sx={{
                fontSize: 22,
                px: 1,
                py: 0.5,
                borderRadius: 999,
                outline: over ? 2 : 0,
                outlineColor: "primary.main",
                "&:hover": { bgcolor: "action.hover" },
            }}
        >
            {label}
        </Link>
    );
}

FolderCrumb.propTypes = {
    label: PropTypes.string,
    current: PropTypes.bool,
    onClick: PropTypes.func,
    onDrop: PropTypes.func,
    onMenu: PropTypes.func,
};

function EmptyState({ view, title, onUpload }) {
    return (
        <Stack
            alignItems="center"
            justifyContent="center"
            spacing={2}
            sx={{ height: "100%", minHeight: 320, textAlign: "center", px: 3 }}
        >
            {view.kind === "folder" ? (
                <CloudUploadOutlinedIcon
                    sx={{ fontSize: 96, color: "text.disabled" }}
                />
            ) : (
                <FolderOpenOutlinedIcon
                    sx={{ fontSize: 96, color: "text.disabled" }}
                />
            )}
            <Typography variant="h6" fontWeight={400}>
                {view.kind === "folder" ? "Chưa có gì ở đây" : title}
            </Typography>
            <Typography color="text.secondary">
                {VIEWS[view.kind]?.empty}
            </Typography>
            {view.kind === "folder" && (
                <Button
                    variant="outlined"
                    onClick={onUpload}
                    startIcon={<CloudUploadOutlinedIcon />}
                >
                    Tải tệp lên
                </Button>
            )}
        </Stack>
    );
}

EmptyState.propTypes = {
    view: PropTypes.object,
    title: PropTypes.string,
    onUpload: PropTypes.func,
};
