import tkinter as tk
from tkinter import ttk
from tkinter import scrolledtext
import calendar as _calendar_module
import json
import math
import os
import shutil
import sys
import ctypes
import tkinter.font as tkfont
from types import SimpleNamespace
from tkinter import filedialog
from docx import Document
from docx.shared import Pt
from tkinter import messagebox
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.shared import RGBColor
from docx.oxml.ns import qn # Required for setting cell background color (now removed for Word)
from docx.oxml import OxmlElement # Required for setting cell background color (now removed for Word)
import datetime
from fpdf import FPDF
import re
import arabic_reshaper
from arabic_reshaper import ArabicReshaper
from bidi.algorithm import get_display

# Strip invisible bidi control characters (LRM, RLM, ALM, embeddings, isolates incl. FSI)
_BIDI_CONTROLS = re.compile(r'[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]')
def clean_bidi(text):
    return _BIDI_CONTROLS.sub('', str(text))
from tkinter import *
from tkinter import Entry, Button, StringVar
from tkinter import Canvas, Scrollbar


# ---------------------------------------------------------------------------
# NativeWinEntry -- Arabic-safe text field (Win32 "EDIT" control)
#
# Tk's own Entry draws a partly highlighted string as separate left-to-right
# pieces, which makes Arabic text overlap while it is being selected. A real
# Windows EDIT control lets Windows (Uniscribe) draw the text and the highlight
# together, so partial selection of Arabic text renders correctly.
# make_text_entry() is used for the fields that can contain Arabic; it falls
# back to a normal ttk.Entry if anything about the native control fails.
# ---------------------------------------------------------------------------
if sys.platform == "win32":
    from collections import deque
    from ctypes import wintypes

    LRESULT, UINT_PTR, DWORD_PTR = ctypes.c_ssize_t, ctypes.c_size_t, ctypes.c_size_t
    WPARAM, LPARAM = wintypes.WPARAM, wintypes.LPARAM
    HWND, HDC, HFONT, HBRUSH = wintypes.HWND, wintypes.HDC, wintypes.HFONT, wintypes.HBRUSH
    SUBCLASSPROC = ctypes.WINFUNCTYPE(LRESULT, HWND, wintypes.UINT, WPARAM, LPARAM, UINT_PTR, DWORD_PTR)

    # Private DLL handles, so the argtypes set here never touch ctypes.windll used elsewhere
    _u32, _g32 = ctypes.WinDLL("user32", use_last_error=True), ctypes.WinDLL("gdi32", use_last_error=True)
    _cc32, _k32 = ctypes.WinDLL("comctl32", use_last_error=True), ctypes.WinDLL("kernel32", use_last_error=True)
    _i, _DW, _B, _WS = ctypes.c_int, wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR
    for _fn, _args, _res in (
        (_k32.GetModuleHandleW, [_WS], wintypes.HMODULE), (_u32.IsWindow, [HWND], _B),
        (_u32.CreateWindowExW, [_DW, _WS, _WS, _DW, _i, _i, _i, _i, HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID], HWND),
        (_u32.DestroyWindow, [HWND], _B), (_u32.MoveWindow, [HWND, _i, _i, _i, _i, _B], _B),
        (_u32.LoadCursorW, [wintypes.HINSTANCE, wintypes.LPVOID], wintypes.HANDLE), (_u32.SetCursor, [wintypes.HANDLE], wintypes.HANDLE),
        (_u32.GetMessageTime, [], wintypes.LONG), (_u32.GetDoubleClickTime, [], wintypes.UINT), (_u32.GetSystemMetrics, [_i], _i),
        (_u32.SetFocus, [HWND], HWND), (_u32.GetFocus, [], HWND), (_u32.GetKeyState, [_i], ctypes.c_short),
        (_u32.GetWindowTextLengthW, [HWND], _i), (_u32.GetWindowTextW, [HWND, wintypes.LPWSTR, _i], _i),
        (_u32.SetWindowTextW, [HWND, _WS], _B), (_u32.SendMessageW, [HWND, wintypes.UINT, WPARAM, LPARAM], LRESULT),
        (_u32.GetWindowLongW, [HWND, _i], wintypes.LONG), (_u32.SetWindowLongW, [HWND, _i, wintypes.LONG], wintypes.LONG),
        (_u32.InvalidateRect, [HWND, wintypes.LPVOID, _B], _B), (_g32.DeleteObject, [wintypes.HGDIOBJ], _B),
        (_g32.CreateFontW, [_i] * 5 + [_DW] * 8 + [_WS], HFONT), (_g32.CreateSolidBrush, [_DW], HBRUSH),
        (_g32.SetTextColor, [HDC, _DW], _DW), (_g32.SetBkColor, [HDC, _DW], _DW),
        (_cc32.SetWindowSubclass, [HWND, SUBCLASSPROC, UINT_PTR, DWORD_PTR], _B),
        (_cc32.RemoveWindowSubclass, [HWND, SUBCLASSPROC, UINT_PTR], _B),
        (_cc32.DefSubclassProc, [HWND, wintypes.UINT, WPARAM, LPARAM], LRESULT),
    ):
        _fn.argtypes, _fn.restype = _args, _res

    # WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | ES_AUTOHSCROLL
    WS_EDIT_BASE, GWL_EXSTYLE, WS_EX_RTL_OPTS = 0x54000080, -20, 0x00003000  # RTL_OPTS = WS_EX_RIGHT | WS_EX_RTLREADING
    WM_SETFOCUS, WM_KILLFOCUS, WM_SETFONT, WM_CONTEXTMENU, WM_NCDESTROY = 0x07, 0x08, 0x30, 0x7B, 0x82
    WM_KEYDOWN, WM_CHAR, WM_COMMAND, WM_CTLCOLOREDIT, WM_CTLCOLORSTATIC = 0x100, 0x102, 0x111, 0x133, 0x138
    EM_GETSEL, EM_SETSEL, EM_REPLACESEL, EM_SETMARGINS, EN_CHANGE = 0xB0, 0xB1, 0xC2, 0xD3, 0x300
    VK_LBUTTON, VK_TAB, VK_RETURN, VK_SHIFT, VK_CONTROL, VK_MENU = 0x01, 0x09, 0x0D, 0x10, 0x11, 0x12
    WM_SETCURSOR, HTCLIENT, IDC_IBEAM = 0x20, 1, 32513
    WM_LBUTTONDOWN, WM_LBUTTONDBLCLK, SM_CXDOUBLECLK, SM_CYDOUBLECLK = 0x201, 0x203, 36, 37
    _IBEAM = _u32.LoadCursorW(None, IDC_IBEAM)  # shared system cursor: never needs freeing

    class NativeWinEntry(tk.Frame):
        """Win32 EDIT control inside a themed tk.Frame, with the ttk.Entry methods this app uses."""
        _instances = {}        # EDIT hwnd -> widget, for every live native field
        _click_hooked = False

        def __init__(self, parent, textvariable=None, width=20, font=None,
                     bg=None, fg=None, border_color=None, focus_color=None):
            # Colours come from the app's own TEntry style, so a native field looks like its ttk neighbours
            st = ttk.Style(parent)

            def look(opt, default, *state):
                try:
                    return st.lookup("TEntry", opt, list(state) or None) or default
                except tk.TclError:
                    return default
            bg, fg = bg or look("fieldbackground", "#FFFDF9"), fg or look("foreground", "#2B2620")
            border_color = border_color or look("bordercolor", "#D8C6A8")
            focus_color = focus_color or look("bordercolor", border_color, "focus")
            super().__init__(parent, bg=bg, bd=0, highlightthickness=2,  # ttk's clam entry border is 2px
                             highlightbackground=border_color, highlightcolor=focus_color, takefocus=1, cursor="xterm")
            self._hwnd = self._host_hwnd = self._hfont = self._hbrush = None
            self._border, self._focus_col = border_color, focus_color
            self._var, self._trace_id, self._syncing, self._closed = textvariable, None, False, False
            self._ret_cbs, self._ctx_cbs = [], []
            self._q, self._sync_pending = deque(), False  # work queued by the Win32 handlers
            self._dblclick = None  # (time, x, y) of the last double-click, to recognise a triple-click
            try:
                self._build(width, font, bg, fg)
            except Exception:
                try:
                    self.destroy()
                except tk.TclError:
                    pass
                raise

        def _build(self, width, font, bg, fg):
            if font is None:  # same font a ttk.Entry uses, so the field looks like its neighbours
                actual = tkfont.Font(root=self.winfo_toplevel(), name="TkTextFont", exists=True).actual()
                fam, sz, bold = actual["family"], int(actual["size"]), actual["weight"] == "bold"
            else:
                fam, sz = font[0], int(font[1]) if len(font) > 1 else 10
                bold = any("bold" in str(s).lower() for s in font[2:])
            mf = tkfont.Font(root=self.winfo_toplevel(), family=fam, size=sz, weight="bold" if bold else "normal")
            line_h = mf.metrics("linespace") + 1
            # Outer size = exactly what a ttk.Entry of this width asks for, so rows line up with the old fields
            try:
                probe = ttk.Entry(self.master, width=int(width))
                out_w, out_h = probe.winfo_reqwidth(), probe.winfo_reqheight()
                probe.destroy()
            except tk.TclError:
                out_w, out_h = max(6, mf.measure("0")) * int(width) + 12, line_h + 5
            req_w = max(40, out_w - 4)
            self.configure(width=out_w, height=out_h)
            self.pack_propagate(False)
            self._host = tk.Frame(self, bg=bg, width=req_w, height=line_h, bd=0, highlightthickness=0, takefocus=0, cursor="xterm")
            self._host.pack(fill="x", expand=True)  # fixed height, centred vertically; EDIT fills it

            self._fg_ref, self._bg_ref = self._colorref(fg), self._colorref(bg)
            self._hbrush = _g32.CreateSolidBrush(self._bg_ref)
            px_h = sz if sz < 0 else -max(1, int(round(sz * self.winfo_fpixels("1i") / 72.0)))  # sz<0 means pixels
            self._hfont = _g32.CreateFontW(px_h, 0, 0, 0, 700 if bold else 400, 0, 0, 0, 1, 0, 0, 5, 0, fam)
            self._host_hwnd = self._host.winfo_id()
            self._hwnd = _u32.CreateWindowExW(0, "EDIT", "", WS_EDIT_BASE, 0, 0, req_w, line_h,
                                              self._host_hwnd, None, _k32.GetModuleHandleW(None), None)
            if not self._hwnd:
                raise OSError("could not create the native EDIT control")
            _u32.SendMessageW(self._hwnd, WM_SETFONT, self._hfont, 1)
            _u32.SendMessageW(self._hwnd, EM_SETMARGINS, 3, (2 << 16) | 2)

            self._e_proc, self._h_proc = SUBCLASSPROC(self._on_edit_msg), SUBCLASSPROC(self._on_host_msg)
            if not (_cc32.SetWindowSubclass(self._hwnd, self._e_proc, 1, 0)
                    and _cc32.SetWindowSubclass(self._host_hwnd, self._h_proc, 2, 0)):
                raise OSError("could not subclass the native EDIT control")
            if self._var is not None:
                if self._var.get():
                    _u32.SetWindowTextW(self._hwnd, str(self._var.get()))
                self._trace_id = self._var.trace_add("write", self._on_var_write)

            self._host.bind("<Configure>", lambda e: self._valid() and _u32.MoveWindow(
                self._hwnd, 0, 0, max(1, e.width), max(1, e.height), True))
            super().bind("<FocusIn>", lambda _e: self.after_idle(self.focus_set))
            super().bind("<Button-1>", lambda _e: self.focus_set())
            super().bind("<Destroy>", self._on_destroy)
            self.after(15, self._poll)
            NativeWinEntry._instances[self._hwnd] = self
            if not NativeWinEntry._click_hooked:  # one app-wide hook, installed by the first native field
                NativeWinEntry._click_hooked = True
                self.bind_all("<ButtonPress>", NativeWinEntry._on_any_click, add="+")

        # ---- helpers -------------------------------------------------------
        def _valid(self):
            return bool(self._hwnd and _u32.IsWindow(self._hwnd))

        def _colorref(self, c):
            r, g, b = (v >> 8 for v in self.winfo_rgb(c))
            return r | (g << 8) | (b << 16)

        # Windows counts UTF-16 units, Python counts code points; convert between them
        @staticmethod
        def _py_to_u16(t, idx):
            return len(t[:max(0, min(idx, len(t)))].encode("utf-16-le")) // 2

        @staticmethod
        def _u16_to_py(t, u16):
            raw = t.encode("utf-16-le")
            return 0 if u16 <= 0 else len(raw[:min(u16 * 2, len(raw))].decode("utf-16-le", errors="ignore"))

        def _raw_sel(self):
            s, e = wintypes.DWORD(0), wintypes.DWORD(0)
            if self._valid():
                _u32.SendMessageW(self._hwnd, EM_GETSEL, ctypes.addressof(s), ctypes.addressof(e))
            return int(s.value), int(e.value)

        def _resolve(self, idx, t=None):
            t = self.get() if t is None else t
            if isinstance(idx, int) or str(idx).lstrip("-").isdigit():
                return max(0, min(int(idx), len(t)))
            s, (u_s, u_e) = str(idx), self._raw_sel()
            if s == str(tk.END):
                return len(t)
            if s == str(tk.INSERT):
                return self._u16_to_py(t, u_e)
            if s in (str(tk.SEL_FIRST), str(tk.SEL_LAST)) and u_s != u_e:
                return self._u16_to_py(t, min(u_s, u_e) if s == str(tk.SEL_FIRST) else max(u_s, u_e))
            raise tk.TclError(f'bad entry index "{idx}"')

        # ---- Win32 message handling ---------------------------------------
        # These run INSIDE Windows/Tcl message dispatch. Calling back into Tk from here (after, configure,
        # variable access, winfo_*) crashes Python ("PyEval_RestoreThread: NULL tstate"), so the handlers only
        # use Win32 calls and queue everything else for _poll(), which runs as an ordinary Tk timer callback.
        # They return None to let Windows handle the message normally; exceptions are swallowed so a bug
        # can never block typing or mouse input.
        def _on_host_msg(self, hwnd, msg, wp, lp, _uid, _ref):
            try:
                r = self._host_msg(hwnd, msg, wp, lp)
            except Exception:
                r = None
            return _cc32.DefSubclassProc(hwnd, msg, wp, lp) if r is None else r

        def _on_edit_msg(self, hwnd, msg, wp, lp, _uid, _ref):
            try:
                r = self._edit_msg(hwnd, msg, wp, lp)
            except Exception:
                r = None
            return _cc32.DefSubclassProc(hwnd, msg, wp, lp) if r is None else r

        def _host_msg(self, hwnd, msg, wp, lp):
            if msg in (WM_CTLCOLOREDIT, WM_CTLCOLORSTATIC) and lp == self._hwnd:
                _g32.SetTextColor(wp, self._fg_ref)
                _g32.SetBkColor(wp, self._bg_ref)
                return self._hbrush
            if msg == WM_COMMAND and lp == self._hwnd and ((wp >> 16) & 0xFFFF) == EN_CHANGE:
                self._queue("sync")
            elif msg == WM_NCDESTROY:
                _cc32.RemoveWindowSubclass(hwnd, self._h_proc, 2)
            return None

        def _queue(self, kind, *args):
            if kind == "sync":
                if self._sync_pending:
                    return
                self._sync_pending = True
            self._q.append((kind, args))

        def _edit_msg(self, hwnd, msg, wp, lp):
            if msg in (WM_SETFOCUS, WM_KILLFOCUS):
                self._queue("focus", msg == WM_SETFOCUS)
            elif msg == WM_KEYDOWN:
                ctrl, alt, shift = (bool(_u32.GetKeyState(k) & 0x8000) for k in (VK_CONTROL, VK_MENU, VK_SHIFT))
                if wp == ord("A") and ctrl and not alt:  # Ctrl+A = select all (plain EDIT lacks it)
                    _u32.SendMessageW(hwnd, EM_SETSEL, 0, -1)
                    return 0
                if wp == VK_RETURN:
                    self._queue("return")
                    return 0
                if wp == VK_TAB and not ctrl and not alt:
                    self._queue("tab", shift)
                    return 0
            elif msg == WM_LBUTTONDBLCLK:  # Windows selects the word; remember when/where for a possible 3rd click
                self._dblclick = (_u32.GetMessageTime() & 0xFFFFFFFF, ctypes.c_short(lp & 0xFFFF).value,
                                  ctypes.c_short((lp >> 16) & 0xFFFF).value)
            elif msg == WM_LBUTTONDOWN and self._dblclick:  # 3rd click in quick succession = select all, like Tk's Entry
                t0, x0, y0 = self._dblclick
                self._dblclick = None
                x, y = ctypes.c_short(lp & 0xFFFF).value, ctypes.c_short((lp >> 16) & 0xFFFF).value
                if ((_u32.GetMessageTime() & 0xFFFFFFFF) - t0) & 0xFFFFFFFF <= _u32.GetDoubleClickTime() \
                        and abs(x - x0) <= _u32.GetSystemMetrics(SM_CXDOUBLECLK) and abs(y - y0) <= _u32.GetSystemMetrics(SM_CYDOUBLECLK):
                    _u32.SendMessageW(hwnd, EM_SETSEL, 0, -1)
                    return 0
            elif msg == WM_SETCURSOR and (lp & 0xFFFF) == HTCLIENT and _IBEAM:  # also sent while drag-selecting
                _u32.SetCursor(_IBEAM)
                return 1
            elif msg == WM_CHAR and wp in (0x0D, 0x09, 0x01):  # swallow Enter/Tab/Ctrl+A so Windows doesn't beep
                return 0
            elif msg == WM_CONTEXTMENU and self._ctx_cbs:
                # lp == -1: opened from the keyboard (Menu key / Shift+F10); position worked out later
                pos = None if lp == -1 else (ctypes.c_short(lp & 0xFFFF).value, ctypes.c_short((lp >> 16) & 0xFFFF).value)
                self._queue("context", pos)
                return 0
            elif msg == WM_NCDESTROY:
                _cc32.RemoveWindowSubclass(hwnd, self._e_proc, 1)
            return None

        def _poll(self):
            if self._closed:
                return
            while self._q:
                kind, args = self._q.popleft()
                try:
                    getattr(self, "_do_" + kind)(*args)
                except Exception:
                    pass  # one failing action must not stop the others
            try:
                self.after(15, self._poll)
            except tk.TclError:
                pass

        def _do_sync(self):
            self._sync_pending = False
            self._sync_var(to_var=True)

        def _do_focus(self, gained):
            self.configure(highlightbackground=self._focus_col if gained else self._border)
            if gained:
                self._claim_tk_focus()

        def _do_return(self):
            for cb in list(self._ret_cbs):
                cb(SimpleNamespace(widget=self, keysym="Return"))

        def _do_tab(self, back):
            self._step_tab(back)

        def _do_context(self, pos):
            x, y = pos if pos else (self.winfo_rootx() + 12, self.winfo_rooty() + self.winfo_height())
            for cb in list(self._ctx_cbs):
                cb(SimpleNamespace(widget=self, x_root=x, y_root=y))

        # ---- focus ---------------------------------------------------------
        def focus_set(self):
            if self._valid():
                _u32.SetFocus(self._hwnd)

        focus = focus_set

        def _claim_tk_focus(self):
            # A mouse click gives Windows focus to the EDIT without telling Tk. Tell Tk too, so the
            # previously focused Tk field loses its caret and clicking it again works normally.
            if self._closed or not self._valid():
                return
            try:
                if _u32.GetKeyState(VK_LBUTTON) & 0x8000:  # mouse still down: don't disturb a drag-select
                    self.after(40, self._claim_tk_focus)
                elif _u32.GetFocus() == self._hwnd and self.focus_get() is not self:
                    tk.Misc.focus_set(self)  # Tk-level focus; the <FocusIn> binding hands it back to the EDIT
            except (tk.TclError, KeyError):
                pass

        @staticmethod
        def _on_any_click(event):
            # While an EDIT holds the real Windows focus, Tk's own click-to-focus on a normal Tk widget does not
            # take it away (Tk only moves focus when it thinks its own window has it). So after any click on a
            # non-native widget, hand real focus back to whichever widget Tk has chosen for that window.
            try:
                if _u32.GetFocus() not in NativeWinEntry._instances:
                    return
                w = event.widget
                if isinstance(w, NativeWinEntry) or isinstance(getattr(w, "master", None), NativeWinEntry):
                    return  # click on a native field's own border/padding
                top = w.winfo_toplevel()
                target = w.nametowidget(w.tk.call("focus", "-lastfor", top))
                _u32.SetFocus(top.winfo_id())  # real focus onto a Tk window, so Tk will now act on its focus change
                if isinstance(target, NativeWinEntry):
                    target.focus_set()
                elif target is not top:
                    target.focus_force()
            except (tk.TclError, KeyError, AttributeError):
                pass

        def _step_tab(self, back):
            nxt = self.tk_focusPrev() if back else self.tk_focusNext()
            if nxt is not None:
                _u32.SetFocus(self.winfo_toplevel().winfo_id())
                nxt.focus_set()

        # ---- StringVar sync --------------------------------------------------
        def _sync_var(self, to_var):
            if self._var is None or self._syncing:
                return
            self._syncing = True
            try:
                if to_var:
                    self._var.set(self.get())
                elif self._valid() and (val := str(self._var.get())) != self.get():
                    _u32.SetWindowTextW(self._hwnd, val)
            finally:
                self._syncing = False

        def _on_var_write(self, *_):
            self._sync_var(to_var=False)

        # ---- ttk.Entry-compatible API -------------------------------------------
        def get(self):
            if not self._valid():
                return self._var.get() if self._var is not None else ""
            if (n := _u32.GetWindowTextLengthW(self._hwnd)) <= 0:
                return ""
            buf = ctypes.create_unicode_buffer(n + 1)
            _u32.GetWindowTextW(self._hwnd, buf, n + 1)
            return buf.value

        def insert(self, index, string):
            if string and self._valid():
                pos = self._py_to_u16(t := self.get(), self._resolve(index, t))
                buf = ctypes.create_unicode_buffer(str(string).replace("\r\n", " ").replace("\n", " ").replace("\r", " "))
                _u32.SendMessageW(self._hwnd, EM_SETSEL, pos, pos)
                _u32.SendMessageW(self._hwnd, EM_REPLACESEL, 1, ctypes.addressof(buf))
                self._sync_var(to_var=True)

        def delete(self, first, last=None):
            if not self._valid():
                return
            t = self.get()
            s = self._resolve(first, t)
            e = self._resolve(last, t) if last is not None else s + 1
            if s >= e:
                return
            if s == 0 and e >= len(t):
                _u32.SetWindowTextW(self._hwnd, "")
            else:
                empty = ctypes.create_unicode_buffer("")
                _u32.SendMessageW(self._hwnd, EM_SETSEL, self._py_to_u16(t, s), self._py_to_u16(t, e))
                _u32.SendMessageW(self._hwnd, EM_REPLACESEL, 1, ctypes.addressof(empty))
            self._sync_var(to_var=True)

        def index(self, idx):
            return self._resolve(idx)

        def icursor(self, idx):
            self.selection_range(idx, idx)

        def selection_present(self):
            s, e = self._raw_sel()
            return s != e

        def selection_range(self, start, end):
            if self._valid():
                t = self.get()
                _u32.SendMessageW(self._hwnd, EM_SETSEL, self._py_to_u16(t, self._resolve(start, t)),
                                  self._py_to_u16(t, self._resolve(end, t)))

        def selection_clear(self):
            self.icursor(tk.INSERT)

        def bind(self, sequence=None, func=None, add=None):
            # <Return> and <Button-3> come from the EDIT control, not from Tk, so they are routed here
            cbs = self._ret_cbs if sequence in ("<Return>", "<KP_Enter>") else self._ctx_cbs if sequence == "<Button-3>" else None
            if cbs is not None and callable(func):
                if not add:
                    cbs.clear()
                cbs.append(func)
                return None
            return super().bind(sequence=sequence, func=func, add=add)

        # ---- cleanup ---------------------------------------------------------
        def _on_destroy(self, event):
            if event.widget is not self or self._closed:
                return
            self._closed = True
            NativeWinEntry._instances.pop(self._hwnd, None)
            if self._var is not None and self._trace_id is not None:
                try:
                    self._var.trace_remove("write", self._trace_id)
                except tk.TclError:
                    pass
            if self._valid():
                _cc32.RemoveWindowSubclass(self._hwnd, self._e_proc, 1)
                _u32.DestroyWindow(self._hwnd)
            if self._host_hwnd and _u32.IsWindow(self._host_hwnd):
                _cc32.RemoveWindowSubclass(self._host_hwnd, self._h_proc, 2)
            for obj in (self._hfont, self._hbrush):
                if obj:
                    _g32.DeleteObject(obj)
            self._hwnd = self._host_hwnd = self._hfont = self._hbrush = None


def make_text_entry(parent, textvariable=None, width=20):
    """Arabic-safe entry field on Windows; a plain ttk.Entry anywhere else or if the native control fails."""
    if sys.platform == "win32":
        try:
            return NativeWinEntry(parent, textvariable=textvariable, width=width)
        except Exception:
            pass
    return ttk.Entry(parent, textvariable=textvariable, width=width)


def _latin1_safe(text):
    """Replace characters the PDF core fonts cannot draw (e.g. Arabic) with '?'."""
    return str(text).encode("latin-1", "replace").decode("latin-1")


class FontFallbackFPDF(FPDF):
    """
    FPDF that can stand in a built-in PDF core font (Helvetica/Courier) for
    a custom font name the report code asks for, when that font's .ttf file
    could not be found anywhere. Core fonts have no Arabic glyphs, so text
    drawn while one is active has non-Latin characters replaced with '?'
    instead of crashing the PDF generation.
    """
    core_font_map = {}  # custom font name -> (core family, core style); set per instance

    def set_font(self, family=None, style="", size=0, *args, **kwargs):
        self._current_font_is_core = family in self.core_font_map
        if self._current_font_is_core:
            core_family, core_style = self.core_font_map[family]
            family = core_family
            style = (style or "") + core_style
        return super().set_font(family, style, size, *args, **kwargs)

    def cell(self, *args, **kwargs):
        if getattr(self, "_current_font_is_core", False):
            args = list(args)
            if len(args) > 2 and isinstance(args[2], str):
                args[2] = _latin1_safe(args[2])
            for key in ("txt", "text"):
                if isinstance(kwargs.get(key), str):
                    kwargs[key] = _latin1_safe(kwargs[key])
        return super().cell(*args, **kwargs)


class SaturdayCalendarPopup(tk.Toplevel):
    """
    A lightweight month-grid calendar popup that always starts the week on
    Saturday (the standard week start in Egypt/the Gulf), unlike tkcalendar's
    DateEntry, which only supports starting on Monday or Sunday.

    Two modes:
      - single: click one day -> calls on_select(date) and closes
      - range:  click a start day, then an end day -> calls
                on_select(start_date, end_date) and closes. The in-progress
                start date is highlighted while waiting for the second click.

    Weekend columns (as configured via the app's "Set Weekend" setting) are
    visually distinguished from weekday columns.
    """

    # Saturday-first weekday order: 5=Sat, 6=Sun, 0=Mon, 1=Tue, 2=Wed, 3=Thu, 4=Fri
    SATURDAY_FIRST_ORDER = [5, 6, 0, 1, 2, 3, 4]
    DAY_HEADER_LABELS = ["Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri"]

    def __init__(self, parent, weekend_days, mode="single", on_select=None, initial_date=None):
        super().__init__(parent)
        self.weekend_days = set(weekend_days) if weekend_days else {4, 5}
        self.mode = mode  # "single" or "range"
        self.on_select = on_select

        self.title("Select Date")
        self.resizable(False, False)
        self.transient(parent)
        self.grab_set()
        self.configure(bg="#F3EAD8")  # matches the app's panel background

        today = datetime.date.today()
        base_date = initial_date if initial_date else today
        self.current_year = base_date.year
        self.current_month = base_date.month

        self.range_start = None  # set after first click in range mode

        self.header_frame = ttk.Frame(self)
        self.header_frame.pack(fill="x", padx=6, pady=(6, 0))

        self.prev_btn = ttk.Button(self.header_frame, text="\u25c0", width=3, command=self.go_prev_month)
        self.prev_btn.pack(side="left")

        self.month_label = ttk.Label(self.header_frame, text="", anchor="center", font=("Segoe UI", 10, "bold"))
        self.month_label.pack(side="left", expand=True, fill="x")

        self.next_btn = ttk.Button(self.header_frame, text="\u25b6", width=3, command=self.go_next_month)
        self.next_btn.pack(side="right")

        self.status_label = ttk.Label(self, text="", anchor="center", foreground="#555555")
        if self.mode == "range":
            self.status_label.pack(fill="x", padx=6, pady=(4, 0))

        self.grid_frame = ttk.Frame(self)
        self.grid_frame.pack(padx=6, pady=6)

        self.day_buttons = []  # list of button widgets for current grid, cleared each redraw
        self.draw_calendar()

    def go_prev_month(self):
        self.current_month -= 1
        if self.current_month < 1:
            self.current_month = 12
            self.current_year -= 1
        self.draw_calendar()

    def go_next_month(self):
        self.current_month += 1
        if self.current_month > 12:
            self.current_month = 1
            self.current_year += 1
        self.draw_calendar()

    def draw_calendar(self):
        for widget in self.grid_frame.winfo_children():
            widget.destroy()
        self.day_buttons = []

        month_name = _calendar_module.month_name[self.current_month]
        self.month_label.config(text=f"{month_name} {self.current_year}")

        if self.mode == "range" and self.range_start:
            self.status_label.config(
                text=f"Start: {self.range_start.strftime('%d/%m/%Y')} \u2014 now pick the end date"
            )
        elif self.mode == "range":
            self.status_label.config(text="Click the start date")

        # Day-of-week headers, Saturday first
        for col, label in enumerate(self.DAY_HEADER_LABELS):
            is_weekend_col = self.SATURDAY_FIRST_ORDER[col] in self.weekend_days
            fg = "#a95007" if is_weekend_col else "#333333"
            ttk.Label(self.grid_frame, text=label, width=4, anchor="center",
                      font=("Segoe UI", 9, "bold"), foreground=fg).grid(row=0, column=col, padx=1, pady=1)

        cal = _calendar_module.Calendar(firstweekday=5)  # 5 = Saturday, per Python's calendar module (Mon=0)
        month_days = cal.monthdayscalendar(self.current_year, self.current_month)

        today = datetime.date.today()

        for row_idx, week in enumerate(month_days, start=1):
            for col_idx, day_num in enumerate(week):
                if day_num == 0:
                    continue  # blank cell, day belongs to adjacent month

                this_date = datetime.date(self.current_year, self.current_month, day_num)
                weekday_py = this_date.weekday()  # Monday=0..Sunday=6
                is_weekend_day = weekday_py in self.weekend_days
                is_today = (this_date == today)
                is_range_start = (self.mode == "range" and self.range_start == this_date)

                style_name = "Calendar.TButton"
                if is_range_start:
                    style_name = "CalendarSelected.TButton"
                elif is_today:
                    style_name = "CalendarToday.TButton"
                elif is_weekend_day:
                    style_name = "CalendarWeekend.TButton"

                btn = ttk.Button(
                    self.grid_frame, text=str(day_num), width=4, style=style_name,
                    command=lambda d=this_date: self.on_day_clicked(d)
                )
                btn.grid(row=row_idx, column=col_idx, padx=1, pady=1)
                self.day_buttons.append(btn)

        self._setup_styles()

    def _setup_styles(self):
        style = ttk.Style(self)
        try:
            style.configure("Calendar.TButton", padding=2)
            style.configure("CalendarWeekend.TButton", padding=2, foreground="#FFFFFF",
                             background="#B08D57")
            style.configure("CalendarToday.TButton", padding=2, background="#FFFFFF", foreground="#1a5276",
                             font=("Segoe UI", 9, "bold"))
            style.configure("CalendarSelected.TButton", padding=2, background="#cfe8cf")
        except tk.TclError:
            pass

    def on_day_clicked(self, selected_date):
        if self.mode == "single":
            if self.on_select:
                self.on_select(selected_date)
            self.destroy()
        else:  # range mode
            if self.range_start is None:
                self.range_start = selected_date
                self.draw_calendar()
            else:
                start, end = self.range_start, selected_date
                if end < start:
                    start, end = end, start
                if self.on_select:
                    self.on_select(start, end)
                self.destroy()


class DatePickerEntry(ttk.Frame):
    """
    A drop-in replacement for tkcalendar's DateEntry: a read-only Entry
    showing dd/MM/yyyy, paired with a small button that opens a
    SaturdayCalendarPopup for picking the date. Writes into the given
    StringVar in the same dd/MM/yyyy format the rest of the app already
    expects, so no downstream save/edit/report code needs to change.
    """

    def __init__(self, parent, textvariable, get_weekend_days, width=12, **kwargs):
        super().__init__(parent)
        self.textvariable = textvariable
        self.get_weekend_days = get_weekend_days

        self.entry = ttk.Entry(self, textvariable=self.textvariable, width=width, state="readonly", **kwargs)
        self.entry.pack(side="left")

        self.pick_btn = ttk.Button(self, text="Cal", width=4, command=self.open_picker)
        self.pick_btn.pack(side="left", padx=(2, 0))

    def open_picker(self):
        initial = None
        current_text = self.textvariable.get()
        if current_text:
            try:
                initial = datetime.datetime.strptime(current_text, "%d/%m/%Y").date()
            except ValueError:
                initial = None

        SaturdayCalendarPopup(
            self.winfo_toplevel(),
            weekend_days=self.get_weekend_days(),
            mode="single",
            on_select=self._on_date_chosen,
            initial_date=initial
        )

    def _on_date_chosen(self, chosen_date):
        self.textvariable.set(chosen_date.strftime("%d/%m/%Y"))


class DateRangePickerEntry(ttk.Frame):
    """
    Companion widget for the Custom Range dialog: a read-only Entry paired
    with a button that opens a SaturdayCalendarPopup in range mode (click
    start day, then end day). Writes the compact "dd-dd/MM/yyyy" format when
    both dates share the same month and year (e.g. "09-10/07/2026"), or the
    full "dd/MM/yyyy-dd/MM/yyyy" format when the range crosses a month or
    year boundary (e.g. "30/06/2026-05/07/2026").
    """

    def __init__(self, parent, textvariable, get_weekend_days, width=22, **kwargs):
        super().__init__(parent)
        self.textvariable = textvariable
        self.get_weekend_days = get_weekend_days

        self.entry = ttk.Entry(self, textvariable=self.textvariable, width=width, state="readonly", **kwargs)
        self.entry.pack(side="left")

        self.pick_btn = ttk.Button(self, text="Cal", width=4, command=self.open_picker)
        self.pick_btn.pack(side="left", padx=(2, 0))

    def open_picker(self):
        SaturdayCalendarPopup(
            self.winfo_toplevel(),
            weekend_days=self.get_weekend_days(),
            mode="range",
            on_select=self._on_range_chosen
        )

    def _on_range_chosen(self, start_date, end_date):
        if start_date.month == end_date.month and start_date.year == end_date.year:
            text = f"{start_date.day:02d}-{end_date.day:02d}/{start_date.month:02d}/{start_date.year}"
        else:
            text = f"{start_date.strftime('%d/%m/%Y')}-{end_date.strftime('%d/%m/%Y')}"
        self.textvariable.set(text)


class CalculatorFrame(tk.Frame):
    def __init__(self, parent, *args, **kwargs):
        super().__init__(parent, *args, **kwargs)

        # State variables for the calculator logic
        self.current_input = "0"  # The number currently being typed
        self.previous_value = 0.0  # The result of the last operation or the first number
        self.operator = None  # The pending operator (+, -, *, /)
        self.clear_on_next_digit = True  # True if the next digit should start a new number
        self.history_string = ""  # The full expression for the history display

        # StringVars for Tkinter display updates
        self.history_text_var = StringVar(value="")
        self.input_text_var = StringVar(value="0")

        self.create_calculator_ui()

    def create_calculator_ui(self):
        # Let this frame's own column 0 expand to fill whatever width its
        # parent grants it (parent places this frame with sticky="ew").
        # Without this, extra width has nowhere to go and the frame just
        # sits at its minimum natural size, floating in leftover space.
        self.grid_columnconfigure(0, weight=1)

        # Frame for displays
        display_frame = ttk.Frame(self, style="Calculator.TFrame")
        display_frame.grid(row=0, column=0, padx=5, pady=5, sticky="ew")
        display_frame.grid_columnconfigure(0, weight=1) # Allow display to expand

        # History display (smaller font)
        self.history_field = Entry(display_frame, font=('Segoe UI', 10), textvariable=self.history_text_var,
                                   width=25, bd=0, bg="#F3EAD8", fg="#2B2620", justify='right', state='readonly',
                                   readonlybackground="#F3EAD8")
        self.history_field.grid(row=0, column=0, sticky="ew")

        # Current input/result display (larger font)
        self.input_field = Entry(display_frame, font=('Segoe UI', 18, 'bold'), textvariable=self.input_text_var,
                                 width=15, insertwidth=4, insertbackground="#2B2620", bg="#F3EAD8", fg="#2B2620",
                                 justify='right', state='readonly', readonlybackground="#F3EAD8")
        self.input_field.grid(row=1, column=0, sticky="ew")

        # --- NEW: Right-click Copy menu for calculator result ---
        self.calculator_context_menu = tk.Menu(self, tearoff=0)
        self.calculator_context_menu.add_command(label="Copy", command=self.copy_calculator_result)
        self.input_field.bind("<Button-3>", self.show_calculator_context_menu)
        # --- END NEW ---

        # Frame for buttons -- sticky="ew" so it stretches to the same
        # width as display_frame above it, instead of sitting at its own
        # minimum natural size (which was causing the display row to look
        # wider than the button grid beneath it).
        buttons_frame = ttk.Frame(self, style="Calculator.TFrame")
        buttons_frame.grid(row=1, column=0, padx=5, pady=5, sticky="ew")

        buttons = [
            "C", "⌫", "/", "*",
            "7", "8", "9", "-",
            "4", "5", "6", "+",
            "1", "2", "3", "=",
            "0", "."
        ]

        # Configure button column weights for even distribution
        buttons_frame.grid_columnconfigure(0, weight=1)
        buttons_frame.grid_columnconfigure(1, weight=1)
        buttons_frame.grid_columnconfigure(2, weight=1)
        buttons_frame.grid_columnconfigure(3, weight=1)

        # Number buttons use the calculator's own muted style so they read
        # as distinct from the app's teal action buttons elsewhere; C and
        # Bksp use a separate "control" style (neither digit nor operator);
        # math operator buttons use the brown accent -- echoing how
        # Windows 7 Calculator visually separates these three categories.
        digit_keys = {"0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "."}
        control_keys = {"C", "⌫"}

        row, col = 0, 0
        for button_text in buttons:
            if button_text in digit_keys:
                btn_style = "CalcDigit.TButton"
            elif button_text == "⌫":
                btn_style = "CalcBackspace.TButton"
            elif button_text in control_keys:
                btn_style = "CalcControl.TButton"
            else:
                btn_style = "CalcOperator.TButton"
            if button_text == "=":
                # Equal button spans two columns
                ttk.Button(buttons_frame, text=button_text, style="CalcEquals.TButton", width=4,
                           command=self.bt_equal).grid(row=row, column=col, columnspan=2, sticky="ew", padx=2, pady=2)
                col += 2 # Move to next position after spanning
            elif button_text == "0":
                # "0" spans two columns on the last row, matching the
                # standard calculator layout, so the bottom row isn't left
                # visually shorter than the rows above it
                ttk.Button(buttons_frame, text=button_text, style=btn_style, width=4,
                           command=lambda t=button_text: self.btn_click(t)).grid(row=row, column=col, columnspan=2, sticky="ew", padx=2, pady=2)
                col += 2
            else:
                ttk.Button(buttons_frame, text=button_text, style=btn_style, width=4,
                           command=lambda t=button_text: self.btn_click(t)).grid(row=row, column=col, sticky="ew", padx=2, pady=2)
                col += 1
            
            if col > 3: # Reset column and increment row after 4 columns (or 2 for =)
                col = 0
                row += 1

    # --- NEW: Methods for calculator context menu ---
    def copy_calculator_result(self):
        selected_text = self.input_text_var.get()
        self.clipboard_clear()
        self.clipboard_append(selected_text)
        # No need for self.root.update() as this is within a frame,
        # the clipboard operations are handled by Tkinter's root.
        
    def show_calculator_context_menu(self, event):
        # Post the context menu at the mouse position
        self.calculator_context_menu.post(event.x_root, event.y_root)
    # --- END NEW ---

    def _format_number_for_display(self, num_val):
        """
        Formats a number for display, removing trailing .0 if it's a whole number.
        """
        if isinstance(num_val, float) and num_val.is_integer():
            return str(int(num_val))
        return str(num_val)

    def _perform_pending_operation(self, value_to_use):
        """
        Perform the pending operation with self.previous_value and value_to_use,
        updating self.previous_value.
        """
        if self.operator == "+":
            self.previous_value += value_to_use
        elif self.operator == "-":
            self.previous_value -= value_to_use
        elif self.operator == "*":
            self.previous_value *= value_to_use
        elif self.operator == "/":
            if value_to_use == 0:
                messagebox.showerror("Error", "Division by zero!")
                self.bt_clear()
                return False # Indicate error
            self.previous_value /= value_to_use
        return True # Indicate success

    def btn_click(self, item):
        if item.isdigit() or item == ".":
            if self.clear_on_next_digit:
                # If we are starting a new number (after an operator or clear/equals)
                if self.operator: # After an operator, append the new number to the history string
                    self.history_string = self.history_string + " " + item
                else: # After clear or equals, start a fresh history string with the new number
                    self.history_string = item
                self.current_input = item if item != "." else "0."
                self.clear_on_next_digit = False
            else:
                # If we are continuing to type the current number
                if item == "." and "." in self.current_input:
                    return
                self.current_input += item
                # Update the last number in the history string
                current_history_parts = self.history_string.split()
                if current_history_parts:
                    current_history_parts[-1] = self.current_input
                    self.history_string = " ".join(current_history_parts)
                # If history is empty, it means we're typing the very first number
                # and it should already be in self.history_string from the 'clear_on_next_digit' block.
                # No need to append here unless history was somehow out of sync.

            self.input_text_var.set(self.current_input)
            self.history_text_var.set(self.history_string) # Always update history text var

        elif item in ["+", "-", "*", "/"]:
            # A number was just typed, or we are chaining operations from a result
            if self.current_input != "0" or (self.current_input == "0" and not self.clear_on_next_digit and self.operator):
                try:
                    current_val = float(self.current_input)
                    if self.operator:
                        if not self._perform_pending_operation(current_val):
                            return
                    else:
                        self.previous_value = current_val
                    
                    self.operator = item
                    self.clear_on_next_digit = True
                    self.input_text_var.set(self._format_number_for_display(self.previous_value))
                    self.history_string = self._format_number_for_display(self.previous_value) + " " + item
                    self.history_text_var.set(self.history_string)
                    self.current_input = "0" # Reset current input for next number
                except ValueError:
                    messagebox.showerror("Error", "Invalid number format!")
                    self.bt_clear()
            elif self.operator: # Operator pressed without a new number, replace existing operator
                self.operator = item
                # Update history by replacing the last operator
                current_history_parts = self.history_string.split()
                if current_history_parts and current_history_parts[-1] in ["+", "-", "*", "/"]:
                    current_history_parts[-1] = item
                    self.history_string = " ".join(current_history_parts)
                else: # This case should ideally not happen if history_string is always correct
                    self.history_string = self.input_text_var.get() + " " + item
                self.history_text_var.set(self.history_string)
            # If no current_input and no operator (e.g., `+` at start), do nothing

        elif item == "C":
            self.bt_clear()
        elif item == "⌫":
            if not self.clear_on_next_digit: # If currently typing a number
                self.current_input = self.current_input[:-1]
                if not self.current_input: # If current_input becomes empty
                    self.current_input = "0"
                    self.clear_on_next_digit = True
                self.input_text_var.set(self.current_input)

                # Update the last number in the history string
                current_history_parts = self.history_string.split()
                if current_history_parts and current_history_parts[-1].replace('.', '').isdigit():
                    current_history_parts[-1] = self.current_input
                    self.history_string = " ".join(current_history_parts)
                # If history is empty, it means we're typing the very first number
                # and it should already be in self.history_string. No special handling needed here.
                self.history_text_var.set(self.history_string) # Always update history text var

            else: # If not typing a number (i.e., display shows a result or intermediate value)
                self.bt_clear() # Backspace acts like C

    def bt_equal(self):
        if self.current_input and (self.operator or self.history_string): # current_input exists, and either an operator is pending or there's history
            try:
                current_val = float(self.current_input)
                
                # Capture the history string *before* performing the operation,
                # as it should contain the full expression before the '='.
                # If there's a pending operator, the history string should already
                # include the last number.
                final_expression_history = self.history_string 

                if self.operator: # Perform pending operation
                    if not self._perform_pending_operation(current_val):
                        return
                    # The history string already contains the last number, just append '='
                    final_expression_history = f"{final_expression_history} ="
                else: # If no operator, but there's a number in current_input (e.g., just typed 5 then =)
                    self.previous_value = current_val
                    # History should just be the number and then '='
                    final_expression_history = f"{self._format_number_for_display(current_val)} ="

                self.history_text_var.set(final_expression_history) # Update history display
                self.input_text_var.set(self._format_number_for_display(self.previous_value)) # Update result display
                
                self.current_input = self._format_number_for_display(self.previous_value) # Set current_input to the result
                self.operator = None # No pending operator after equals
                self.clear_on_next_digit = True
                self.history_string = final_expression_history # Store the final history for potential chaining
            except ValueError:
                messagebox.showerror("Error", "Invalid number format!")
                self.bt_clear()
            except Exception as e:
                messagebox.showerror("Error", f"Calculation error: {e}!")
                self.bt_clear()
        else: # If '=' is pressed repeatedly or without a complete expression
            if self.previous_value != 0.0:
                self.history_string = f"{self._format_number_for_display(self.previous_value)} ="
                self.history_text_var.set(self.history_string)
                self.input_text_var.set(self._format_number_for_display(self.previous_value))
                self.current_input = self._format_number_for_display(self.previous_value)
            else:
                self.bt_clear()
            self.clear_on_next_digit = True
            self.operator = None

    def bt_clear(self):
        self.current_input = "0"
        self.previous_value = 0.0
        self.operator = None
        self.clear_on_next_digit = True
        self.history_string = ""
        self.history_text_var.set("")
        self.input_text_var.set("0")


class TranslationCalculatorApp:
    def __init__(self, root):
        self.root = root
        # The icon is cosmetic: if the file is missing or unreadable, open
        # with the default window icon instead of failing to launch.
        try:
            self.root.iconbitmap(default='icon1/Cal1.ico')
        except Exception:
            pass
        self.root.title("K&A Translation Calculator")
        # Get the screen width and height
        screen_width = ctypes.windll.user32.GetSystemMetrics(0)
        screen_height = ctypes.windll.user32.GetSystemMetrics(1)

        # Initialize the total overtime words by summing saved entries fresh
        self.total_overtime_words = 0  # will be recalculated after data loads

        # Load data from JSON files
        self.load_salary_insurance_data()
        self.load_weekend_days()

        # Set the geometry to the screen width and height
        self.root.geometry(f"{screen_width}x{screen_height}")

        # --- Warm/professional app theme ---
        # Palette: warm cream backgrounds, deep teal primary accent,
        # deep brown secondary accent, soft charcoal text. Chosen to
        # complement the report row coloring (also warm/cream-based).
        self.APP_BG = "#FBF6EE"          # overall app background
        self.PANEL_BG = "#F3EAD8"        # left/right/bottom pane background
        self.PANEL_BORDER = "#D8C6A8"    # pane border
        self.ACCENT_TEAL = "#1F5C55"     # primary accent (buttons, headers)
        self.ACCENT_BROWN = "#6B4226"    # secondary accent (hover/press)
        self.TEXT_DARK = "#2B2620"       # body text, softer than pure black
        self.TEXT_ON_ACCENT = "#FBF6EE"  # text on teal buttons

        self.root.configure(bg=self.APP_BG)

        theme = ttk.Style()
        theme.theme_use("clam")

        theme.configure("TFrame", background=self.PANEL_BG)
        theme.configure("Main.TFrame", background=self.APP_BG)
        theme.configure("TLabel", background=self.PANEL_BG, foreground=self.TEXT_DARK,
                         font=("Segoe UI", 10))
        theme.configure("TLabelframe", background=self.PANEL_BG, foreground=self.TEXT_DARK)
        theme.configure("TLabelframe.Label", background=self.PANEL_BG, foreground=self.TEXT_DARK)

        theme.configure("TEntry", fieldbackground="#FFFDF9", foreground=self.TEXT_DARK,
                         bordercolor=self.PANEL_BORDER, lightcolor=self.PANEL_BORDER,
                         darkcolor=self.PANEL_BORDER)

        theme.configure("TButton", background=self.ACCENT_TEAL, foreground=self.TEXT_ON_ACCENT,
                         bordercolor=self.ACCENT_BROWN, focusthickness=1, focuscolor=self.ACCENT_BROWN,
                         font=("Segoe UI", 9, "bold"), padding=6)
        theme.map("TButton",
                   background=[("active", self.ACCENT_BROWN), ("pressed", self.ACCENT_BROWN)],
                   foreground=[("active", self.TEXT_ON_ACCENT), ("pressed", self.TEXT_ON_ACCENT)])

        theme.configure("TCheckbutton", background=self.PANEL_BG, foreground=self.TEXT_DARK)
        theme.configure("TRadiobutton", background=self.PANEL_BG, foreground=self.TEXT_DARK)

        theme.configure("Treeview", background="#FFFDF9", fieldbackground="#FFFDF9",
                         foreground=self.TEXT_DARK, bordercolor=self.PANEL_BORDER, rowheight=24)
        theme.configure("Treeview.Heading", background=self.ACCENT_TEAL, foreground=self.TEXT_ON_ACCENT,
                         font=("Segoe UI", 9, "bold"))
        theme.map("Treeview.Heading", background=[("active", self.ACCENT_BROWN)])
        theme.map("Treeview", background=[("selected", self.ACCENT_TEAL)],
                   foreground=[("selected", self.TEXT_ON_ACCENT)])

        theme.configure("TScrollbar", background=self.PANEL_BG, troughcolor=self.APP_BG,
                         bordercolor=self.PANEL_BORDER)

        # Calculator panel styling is visually distinct from the tracker
        # panels, per the agreed direction: soft warm white with a brass
        # border, standing apart from the rest of the app.
        self.CALC_BG = "#FFFDF9"
        self.CALC_BORDER = "#B08D57"
        theme.configure("Calculator.TFrame", background=self.CALC_BG)
        theme.configure("Calculator.TLabel", background=self.CALC_BG, foreground=self.TEXT_DARK)

        # Calculator buttons: muted neutral for digits, brown accent for
        # operators, teal accent for equals -- visually distinct from the
        # app's own teal action buttons, echoing the digit/operator/equals
        # separation in Windows 7 Calculator. Each style below explicitly
        # maps its own foreground for every state (normal/active/pressed);
        # without this, ttk falls back to the base TButton's foreground
        # map, which caused digit numerals to render in the wrong color.
        theme.configure("CalcDigit.TButton", background="#EFE6D3", foreground=self.TEXT_DARK,
                         bordercolor=self.PANEL_BORDER, font=("Segoe UI", 9), padding=(4, 3),
                         relief="raised", borderwidth=2)
        theme.map("CalcDigit.TButton",
                   background=[("pressed", "#D8C6A8"), ("active", "#E2D5B8")],
                   foreground=[("pressed", self.TEXT_DARK), ("active", self.TEXT_DARK)],
                   relief=[("pressed", "sunken")])

        # C and Backspace are "control" keys -- distinct from both the
        # neutral digit keys and the brown math operators, so they read as
        # their own category rather than being mistaken for operators.
        theme.configure("CalcControl.TButton", background="#DDD2B8", foreground=self.TEXT_DARK,
                         bordercolor=self.PANEL_BORDER, font=("Segoe UI", 9, "bold"), padding=(4, 3),
                         relief="raised", borderwidth=2)
        theme.map("CalcControl.TButton",
                   background=[("pressed", "#C7B896"), ("active", "#D0C2A2")],
                   foreground=[("pressed", self.TEXT_DARK), ("active", self.TEXT_DARK)],
                   relief=[("pressed", "sunken")])

        # The backspace glyph (U+232B) isn't reliably covered by "Segoe UI"
        # on all Windows installs -- "Segoe UI Symbol" covers it. Same
        # colors as CalcControl, just a symbol-safe font for this one key.
        theme.configure("CalcBackspace.TButton", background="#DDD2B8", foreground=self.TEXT_DARK,
                         bordercolor=self.PANEL_BORDER, font=("Segoe UI", 9, "bold"), padding=(4, 3),
                         relief="raised", borderwidth=2)
        theme.map("CalcBackspace.TButton",
                   background=[("pressed", "#C7B896"), ("active", "#D0C2A2")],
                   foreground=[("pressed", self.TEXT_DARK), ("active", self.TEXT_DARK)],
                   relief=[("pressed", "sunken")])

        theme.configure("CalcOperator.TButton", background=self.ACCENT_BROWN, foreground=self.TEXT_ON_ACCENT,
                         bordercolor="#4A2D18", font=("Segoe UI", 9, "bold"), padding=(4, 3),
                         relief="raised", borderwidth=2)
        theme.map("CalcOperator.TButton",
                   background=[("pressed", "#4A2D18"), ("active", "#563219")],
                   foreground=[("pressed", self.TEXT_ON_ACCENT), ("active", self.TEXT_ON_ACCENT)],
                   relief=[("pressed", "sunken")])

        theme.configure("CalcEquals.TButton", background=self.ACCENT_TEAL, foreground=self.TEXT_ON_ACCENT,
                         bordercolor="#123D38", font=("Segoe UI", 9, "bold"), padding=(4, 3),
                         relief="raised", borderwidth=2)
        theme.map("CalcEquals.TButton",
                   background=[("pressed", "#123D38"), ("active", "#153F3A")],
                   foreground=[("pressed", self.TEXT_ON_ACCENT), ("active", self.TEXT_ON_ACCENT)],
                   relief=[("pressed", "sunken")])

        # Create Panes
        self.create_panes()

        # Data Entry Section
        self.create_data_entry_section()

        # Alignment Controls
        self.create_alignment_controls()

        # Buttons
        self.create_buttons()

        # Initialize overtime_words_var as a StringVar
        self.overtime_words_var = tk.StringVar()

        # Display Basic Salary and Social Insurance labels
        self.display_basic_salary_and_insurance_labels()

        # Load table data from JSON and populate it
        self.load_table_data_from_json()

        # Now that entries are loaded, compute total overtime words fresh
        self.recalculate_total_overtime_words()

        # Create and display labels for "Overtime Pay" and "Total Pay"
        self.create_labels()

        # Bind double-click event to the Treeview to open the edit dialog
        self.table.bind("<Double-1>", self.edit_selected_row)

        # Bind single-click so clicking empty space below/around the rows
        # clears the current selection -- without this, ttk.Treeview keeps
        # the last-selected row highlighted in teal indefinitely, since
        # clicking empty area doesn't deselect by default.
        self.table.bind("<Button-1>", self.on_table_click)

        # Configure grid to achieve the desired layout
        self.root.grid_rowconfigure(0, weight=1)
        self.root.grid_columnconfigure(0, weight=1)
        
        # Report row coloring scheme:
        # - Weekend rows (per the configurable weekend-days setting) all
        #   share one consistent accent color (#F3FAFF, a light blue-tinted
        #   white), so they read as a single visual category, distinct
        #   from the grey/white weekday alternation via its cool tint even
        #   though it's close in lightness.
        # - Weekday rows alternate between two neutral shades, starting
        #   with light grey for the first date group (so row 1 stays
        #   visually separated from the white header row above it), then
        #   white, changing each time the calendar date changes (not per
        #   row), so entries on the same day stay visually grouped.
        self.word_weekend_color = RGBColor(209, 210, 188)   # #F3FAFF
        self.word_weekday_shades = [
            RGBColor(237, 237, 237),  # Light grey (first date group)
            RGBColor(255, 255, 255),  # White (second date group, alternating)
        ]

        self.pdf_weekend_color = (209, 210, 188)
        self.pdf_weekday_shades = [
            (237, 237, 237),
            (255, 255, 255),
        ]

    # Add a method to handle the mouse wheel event
    def on_mousewheel(self, event):
        self.canvas.yview_scroll(-1 * (event.delta // 120), "units")

    def create_panes(self):
        # Create a main frame
        self.main_frame = ttk.Frame(self.root, style="Main.TFrame")
        self.main_frame.grid(row=0, column=0, sticky="nsew")

        # Create two panes, one-third to two-thirds split
        self.left_pane_parent = ttk.Frame(self.main_frame)
        self.right_pane = ttk.Frame(self.main_frame)

        # Create a bottom pane for buttons
        self.bottom_pane = ttk.Frame(self.main_frame)
        
        # Configure grid to achieve the desired layout
        self.main_frame.grid_rowconfigure(0, weight=1)
        self.main_frame.grid_columnconfigure(0, weight=1, uniform="panes")
        self.main_frame.grid_columnconfigure(1, weight=2, uniform="panes")
        
        
        self.left_pane_parent.grid(row=0, column=0, sticky="nsew")
        self.right_pane.grid(row=0, column=1, sticky="nsew")
        self.bottom_pane.grid(row=1, column=0, columnspan=2, sticky="ew")
        self.bottom_pane.grid_columnconfigure(0, weight=1)
        self.bottom_pane.grid_columnconfigure(1, weight=1)
        self.bottom_pane.grid_columnconfigure(2, weight=1)
        self.bottom_pane.grid_columnconfigure(3, weight=1)

        # Create a horizontal separator
        separator = ttk.Separator(self.bottom_pane, orient="horizontal")
        separator.grid(row=0, column=0, columnspan=4, sticky="ew")

        # Add buttons to the bottom pane
        generate_pdf_button = ttk.Button(self.bottom_pane, text="Generate PDF", command=self.generate_pdf)
        generate_word_button = ttk.Button(self.bottom_pane, text="Generate Word", command=self.generate_word)
        set_weekend_button = ttk.Button(self.bottom_pane, text="Set Weekend", command=self.open_set_weekend_dialog)
        clear_all_data_button = ttk.Button(self.bottom_pane, text="Delete All Data", command=self.clear_all_data)

        generate_pdf_button.grid(row=1, column=0, pady=5, padx=5, sticky="w")
        generate_word_button.grid(row=1, column=1, pady=5, padx=5, sticky="w")
        set_weekend_button.grid(row=1, column=2, pady=5, padx=5, sticky="w")
        clear_all_data_button.grid(row=1, column=3, pady=5, padx=5, sticky="e")

        # Create a horizontal separator
        separator = ttk.Separator(self.bottom_pane, orient="horizontal")
        separator.grid(row=2, column=0, columnspan=4, sticky="ew")

        # Add a vertical scrollbar to the right pane
        self.scrollbar = ttk.Scrollbar(self.right_pane, orient="vertical")
        self.scrollbar.pack(side="right", fill="y")

        # Bind the scrollbar to the mouse wheel event
        self.right_pane.bind("<MouseWheel>", self.on_mousewheel)

        # Connect the scrollbar to the right pane
        self.right_pane.grid_rowconfigure(0, weight=1)

        # Create the Treeview widget for displaying entries in the right pane
        self.table = ttk.Treeview(self.right_pane, columns=("S/N", "Date", "File Name", "Total Words", "Overtime Words", "Remarks"))
        self.table.heading("#1", text="S/N")
        self.table.heading("#2", text="Date")
        self.table.heading("#3", text="File Name")
        self.table.heading("#4", text="Total Words")
        self.table.heading("#5", text="Overtime Words")
        self.table.heading("#6", text="Remarks")

        # Define tags for cell alignment
        self.table.tag_configure("left_align", anchor="w")
        self.table.tag_configure("center_align", anchor="center")
        self.table.tag_configure("right_align", anchor="e")

        # Hide the default column
        self.table.column("#0", stretch=0, width=0)

        # Configure column alignment
        self.table.column("#1", width=60, anchor="center")
        self.table.column("#2", width=100, anchor="center")
        self.table.column("#3", width=290)  # Adjust width as needed
        self.table.column("#4", width=100, anchor="center")
        self.table.column("#5", width=100, anchor="center")
        self.table.column("#6", width=100)  # Adjust width as needed

        # Pack the Treeview widget
        self.table.pack(fill="both", expand=True)
        self.scrollbar.config(command=self.table.yview)
        self.table.config(yscrollcommand=self.scrollbar.set)

    def on_left_pane_configure(self, event):
        # Update the scroll region to match the size of the inner frame
        self.left_canvas.config(scrollregion=self.left_canvas.bbox("all"))

    def on_left_canvas_configure(self, event):
        # Keep the inner frame's width matched to the canvas's visible
        # width, so wide content (like the calculator panel) isn't clipped
        # off the right edge and hidden behind the scrollbar.
        self.left_canvas.itemconfig(self.left_canvas_window, width=event.width)

    def create_data_entry_section(self):
        # Add a canvas to the self.left_pane_parent
        self.left_canvas = tk.Canvas(self.left_pane_parent, bg=self.PANEL_BG, highlightthickness=0)
        self.left_canvas.grid(row=0, column=0, sticky="nsew")

        # Add a scrollbar to the canvas
        self.scrollbar2 = ttk.Scrollbar(self.left_pane_parent, orient="vertical", command=self.left_canvas.yview)
        self.scrollbar2.grid(row=0, column=1, sticky="ns")

        # Configure the canvas for scrolling
        self.left_canvas.configure(yscrollcommand=self.scrollbar2.set)

        # Bind the scrollbar to the mouse wheel event on the canvas
        # self.left_canvas.bind_all("<MouseWheel>", lambda event: self.left_canvas.yview_scroll(-1 * (event.delta // 120), "units"))

        # Create a frame inside the canvas to hold your widgets
        self.left_pane = ttk.Frame(self.left_canvas)
        self.left_canvas_window = self.left_canvas.create_window((0, 0), window=self.left_pane, anchor="nw")

        # Configure columns of self.left_pane to expand evenly
        self.left_pane.grid_columnconfigure(0, weight=1)
        self.left_pane.grid_columnconfigure(1, weight=1)
        self.left_pane.grid_columnconfigure(2, weight=1)

        # Update the canvas window when the canvas is resized
        self.left_pane.bind("<Configure>", self.on_left_pane_configure)
        # Keep the inner frame's width matched to the canvas's own width,
        # so content never gets clipped off the right edge
        self.left_canvas.bind("<Configure>", self.on_left_canvas_configure)

        
        # Create Date Label and Date Picker (DateEntry widget)
        date_label = ttk.Label(self.left_pane, text="Date:")
        date_label.grid(row=0, column=0, pady=5, padx=5, sticky="w")

        self.date_var = tk.StringVar()
        date_picker = DatePickerEntry(self.left_pane, textvariable=self.date_var,
                                       get_weekend_days=lambda: getattr(self, "weekend_days", [4, 5]))
        date_picker.grid(row=0, column=1, columnspan=2, padx=5, sticky="w")

        # Create Entry widget for File Name
        file_name_label = ttk.Label(self.left_pane, text="File Name:")
        file_name_label.grid(row=1, column=0, pady=5, padx=5, sticky="w")

        self.file_name_text = make_text_entry(self.left_pane, width=38)
        self.file_name_text.grid(row=1, column=1, padx=5, sticky="w")

        # Create Entry widget and label for Total Words
        total_words_label = ttk.Label(self.left_pane, text="Total Words:")
        total_words_label.grid(row=2, column=0, pady=5, padx=5, sticky="w")

        self.total_words_entry = ttk.Entry(self.left_pane)
        self.total_words_entry.grid(row=2, column=1, padx=5, sticky="w")

        # Create Remarks label and entry widget
        remarks_label = ttk.Label(self.left_pane, text="Remarks:")
        remarks_label.grid(row=3, column=0, pady=5, padx=5, sticky="w")

        self.remarks_entry = make_text_entry(self.left_pane)
        self.remarks_entry.grid(row=3, column=1, columnspan=2, padx=5, sticky="w")

        # Create a context menu for main window entry fields
        self.context_menu = tk.Menu(self.root, tearoff=0)
        self.context_menu.add_command(label="Copy", command=self.copy_text)
        self.context_menu.add_command(label="Cut", command=self.cut_text)
        self.context_menu.add_command(label="Paste", command=self.paste_text)

        # Bind the context menu to the right-click event for each Entry widget
        self.file_name_text.bind("<Button-3>", self.show_context_menu)
        self.total_words_entry.bind("<Button-3>", self.show_context_menu)
        self.remarks_entry.bind("<Button-3>", self.show_context_menu)

        # Create Entry widgets and labels for Basic Salary and Social Insurance
        basic_salary_label = ttk.Label(self.left_pane, text="Basic Salary:")
        basic_salary_label.grid(row=17, column=0, pady=5, padx=5, sticky="w")

        self.basic_salary_entry = ttk.Entry(self.left_pane)
        self.basic_salary_entry.grid(row=17, column=1, columnspan=1, padx=5, sticky="w")

        social_insurance_label = ttk.Label(self.left_pane, text="Social Insurance:")
        social_insurance_label.grid(row=18, column=0, pady=5, padx=5, sticky="w")

        self.social_insurance_entry = ttk.Entry(self.left_pane)
        self.social_insurance_entry.grid(row=18, column=1, columnspan=1, padx=5, sticky="w")

        overtime_hourly_rate_label = ttk.Label(self.left_pane, text="Overtime Page Rate:")
        overtime_hourly_rate_label.grid(row=19, column=0, pady=5, padx=5, sticky="w")

        self.overtime_hourly_rate_entry = ttk.Entry(self.left_pane)
        self.overtime_hourly_rate_entry.grid(row=19, column=1, columnspan=1, padx=5, sticky="w")

        daily_quota_label = ttk.Label(self.left_pane, text="Daily Quota:")
        daily_quota_label.grid(row=20, column=0, pady=5, padx=5, sticky="w")

        self.daily_quota_entry = ttk.Entry(self.left_pane)
        self.daily_quota_entry.grid(row=20, column=1, columnspan=1, padx=5, sticky="w")

        translation_page_label = ttk.Label(self.left_pane, text="Translation Page:")
        translation_page_label.grid(row=21, column=0, pady=5, padx=5, sticky="w")

        self.translation_page_entry = ttk.Entry(self.left_pane)
        self.translation_page_entry.grid(row=21, column=1, columnspan=1, padx=5, sticky="w")

        # Create a Save button
        save_button = ttk.Button(self.left_pane, text="Save", command=self.save_basic_salary_and_insurance)
        save_button.grid(row=23, column=0, columnspan=3, pady=5, padx=5, sticky="w")

        # Pressing Enter in any of the five pay fields (or on the Save button
        # itself) does the same as clicking Save, including the confirmation.
        for pay_widget in (self.basic_salary_entry, self.social_insurance_entry,
                           self.overtime_hourly_rate_entry, self.daily_quota_entry,
                           self.translation_page_entry, save_button):
            pay_widget.bind("<Return>", self.on_return_in_pay_fields)

        # Configure grid weights for resizing
        self.left_pane_parent.grid_rowconfigure(0, weight=1)
        self.left_pane_parent.grid_columnconfigure(0, weight=1)

        # Configure tab order to navigate using the Tab key
        self.date_var.set("")  # Set an initial value for the date picker
        self.date_var.trace_add("write", self.update_tab_order)

    def on_return_in_pay_fields(self, event):
        self.save_basic_salary_and_insurance()
        return "break"

    def _selected_span(self):
        """(start, end) of the highlighted text in the current entry, or None if nothing is selected."""
        entry = self.current_entry
        if entry.selection_present():
            return entry.index(tk.SEL_FIRST), entry.index(tk.SEL_LAST)
        return None

    def copy_text(self):
        # Copy only the highlighted part; with nothing highlighted, copy the whole field
        span = self._selected_span()
        full_text = self.current_entry.get()
        text_to_copy = full_text[span[0]:span[1]] if span else full_text
        if not text_to_copy:
            return  # nothing to copy: keep whatever is already on the clipboard
        self.root.clipboard_clear()
        self.root.clipboard_append(text_to_copy)
        self.root.update()

    def cut_text(self):
        # Cut only the highlighted part; with nothing highlighted, cut the whole field
        span = self._selected_span()
        full_text = self.current_entry.get()
        if span:
            text_to_cut = full_text[span[0]:span[1]]
            self.current_entry.delete(span[0], span[1])
        else:
            text_to_cut = full_text
            self.current_entry.delete(0, tk.END)
        if not text_to_cut:
            return  # nothing was cut: keep whatever is already on the clipboard
        self.root.clipboard_clear()
        self.root.clipboard_append(text_to_cut)
        self.root.update()

    def paste_text(self):
        try:
            text_to_paste = self.root.clipboard_get()
        except tk.TclError:
            return  # clipboard is empty or holds no text
        if self.current_entry.selection_present():
            # Get the indices of the selected text
            start = self.current_entry.index(tk.SEL_FIRST)
            end = self.current_entry.index(tk.SEL_LAST)
            # Delete the selected text
            self.current_entry.delete(start, end)
            # Insert the new text at the start of the former selection
            self.current_entry.insert(start, text_to_paste)
        else:
            # If no selection, insert at the current cursor position
            self.current_entry.insert(tk.INSERT, text_to_paste)

    def show_context_menu(self, event):
        self.current_entry = event.widget
        self.context_menu.post(event.x_root, event.y_root)

    def update_tab_order(self, *args):
        # Update the tab order based on the date picker selection
        if self.date_var.get() == "":
            self.root.option_clear()
        else:
            self.root.option_add("*TButton*highlightThickness", 0)
            self.root.option_add("*TButton.padding", [0, 0])
            self.root.option_add("*TButton.borderWidth", 0)

    def _clear_pay_entries(self):
        self.basic_salary_entry.delete(0, tk.END)
        self.social_insurance_entry.delete(0, tk.END)
        self.overtime_hourly_rate_entry.delete(0, tk.END)
        self.daily_quota_entry.delete(0, tk.END)
        self.translation_page_entry.delete(0, tk.END)

    def save_basic_salary_and_insurance(self):
        # A blank field means "keep the current saved value". Only fields
        # the user actually typed into are changed.
        basic_text = self.basic_salary_entry.get().strip()
        insurance_text = self.social_insurance_entry.get().strip()
        rate_text = self.overtime_hourly_rate_entry.get().strip()
        quota_text = self.daily_quota_entry.get().strip()
        page_text = self.translation_page_entry.get().strip()

        # Current saved state. An empty/missing/damaged file means this is
        # the very first save, so there is no current value to keep.
        first_save = not self._read_json("salary_insurance_data.json", {})
        self.load_salary_insurance_data()
        current_values = {
            "Basic Salary": self.basic_salary,
            "Social Insurance": self.social_insurance,
            "Overtime Page Rate": self.overtime_hourly_rate,
            "Daily Quota": self.daily_quota,
            "Translation Page": int(self.translation_page),
        }

        # Money fields accept decimals; Daily Quota and Translation Page are
        # counts, so stay whole numbers.
        try:
            typed_basic = float(basic_text) if basic_text else None
            typed_insurance = float(insurance_text) if insurance_text else None
            typed_rate = float(rate_text) if rate_text else None
            typed_quota = int(quota_text) if quota_text else None
            typed_page = int(page_text) if page_text else None
            for money in (typed_basic, typed_insurance, typed_rate):
                if money is not None and not math.isfinite(money):
                    raise ValueError("not a finite number")
        except ValueError:
            messagebox.showerror(
                "Input Error",
                "Basic Salary, Social Insurance, and Overtime Page Rate must be valid numbers "
                "(decimals allowed). Daily Quota and Translation Page must be whole numbers."
            )
            return

        typed_numbers = [typed_basic, typed_insurance, typed_rate, typed_quota, typed_page]
        if any(value is not None and value < 0 for value in typed_numbers):
            messagebox.showerror("Input Error", "Values cannot be negative.")
            return

        if typed_page is not None and typed_page == 0:
            messagebox.showerror(
                "Input Error",
                "Translation Page must be greater than 0 -- it is used to divide the overtime words."
            )
            return

        if first_save and (typed_quota is None or typed_page is None):
            messagebox.showerror(
                "Input Error",
                "Nothing has been saved yet, so Daily Quota and Translation Page are required "
                "the first time you save."
            )
            return

        new_values = {
            "Basic Salary": typed_basic if typed_basic is not None else current_values["Basic Salary"],
            "Social Insurance": typed_insurance if typed_insurance is not None else current_values["Social Insurance"],
            "Overtime Page Rate": typed_rate if typed_rate is not None else current_values["Overtime Page Rate"],
            "Daily Quota": typed_quota if typed_quota is not None else current_values["Daily Quota"],
            "Translation Page": typed_page if typed_page is not None else current_values["Translation Page"],
        }

        if not first_save and new_values == current_values:
            messagebox.showinfo("No Changes", "No changes to save.")
            self._clear_pay_entries()
            return

        if not messagebox.askyesno("Confirm Save", "Are you sure you want to save?"):
            return  # leave what the user typed in place

        self.save_basic_salary_and_insurance_to_json(
            new_values["Basic Salary"],
            new_values["Social Insurance"],
            new_values["Overtime Page Rate"],
            new_values["Daily Quota"],
            new_values["Translation Page"],
        )

        # Update every label from the saved file (text only, no new widgets)
        self.refresh_pay_calculations()
        self._clear_pay_entries()

    def save_basic_salary_and_insurance_to_json(self, basic_salary, social_insurance, overtime_hourly_rate, daily_quota, translation_page):
        data = {
            "Basic Salary": basic_salary,
            "Social Insurance": social_insurance,
            "Overtime Page Rate": overtime_hourly_rate,
            "Daily Quota": daily_quota,
            "Translation Page": translation_page
        }

        with open("salary_insurance_data.json", "w") as file:
            json.dump(data, file, indent=4)

    def display_basic_salary_and_insurance_labels(self):
        self.load_salary_insurance_data()

        # Create each label once and keep a reference so later updates only
        # change its text instead of drawing a new label on top of it.
        self.basic_salary_label = ttk.Label(self.left_pane, text="")
        self.basic_salary_label.grid(row=10, column=0, columnspan=3, pady=5, padx=5, sticky="w")

        self.social_insurance_label = ttk.Label(self.left_pane, text="")
        self.social_insurance_label.grid(row=11, column=0, columnspan=3, pady=5, padx=5, sticky="w")

        separator = ttk.Separator(self.left_pane, orient="horizontal")
        separator.grid(row=12, column=0, columnspan=3, sticky="ew")

        self.overtime_hourly_rate_label = ttk.Label(self.left_pane, text="")
        self.overtime_hourly_rate_label.grid(row=13, column=0, columnspan=3, pady=5, padx=5, sticky="w")

        self.daily_quota_label = ttk.Label(self.left_pane, text="")
        self.daily_quota_label.grid(row=14, column=0, columnspan=3, pady=5, padx=5, sticky="w")

        self.translation_page_label = ttk.Label(self.left_pane, text="")
        self.translation_page_label.grid(row=15, column=0, columnspan=3, pady=5, padx=5, sticky="w")

        separator = ttk.Separator(self.left_pane, orient="horizontal")
        separator.grid(row=16, column=0, columnspan=3, sticky="ew")

        self.update_salary_labels()

    def update_salary_labels(self):
        """Set the text of the five saved-value labels (single source of formatting)."""
        if not hasattr(self, "basic_salary_label"):
            return
        self.basic_salary_label.config(text=f"Basic Salary: LE {self.basic_salary:.2f}")
        self.social_insurance_label.config(text=f"Social Insurance: LE {self.social_insurance:.2f}")
        self.overtime_hourly_rate_label.config(text=f"Overtime Page Rate: LE {self.overtime_hourly_rate:.2f}")
        self.daily_quota_label.config(text=f"Daily Quota: {self._fmt_count(self.daily_quota)}")
        self.translation_page_label.config(text=f"Translation Page: {self._fmt_count(self.translation_page)}")

    def create_alignment_controls(self):
        # Create alignment controls for the table

        # Create a Label and set it to be in the left pane
        # alignment_label = ttk.Label(self.left_pane, text="Alignment:")
        # alignment_label.grid(row=6, column=0, pady=5, padx=5, sticky="w")

        # Create Radio Buttons for Line Alignment
        # Create Radio Buttons for Line Alignment
        self.alignment_var = tk.StringVar(value="left")  # Default alignment is left
        # left_radio = ttk.Radiobutton(self.left_pane, text="Left", variable=self.alignment_var, value="left")
        # center_radio = ttk.Radiobutton(self.left_pane, text="Center", variable=self.alignment_var, value="center")
        # right_radio = ttk.Radiobutton(self.left_pane, text="Right", variable=self.alignment_var, value="right")

        # left_radio.grid(row=6, column=1, padx=5, sticky="w")
        #center_radio.grid(row=7, column=1, padx=5, sticky="w")
        # right_radio.grid(row=7, column=2, padx=5, sticky="w")

        # Bind the Treeview selection event to apply alignment when the selection changes
        # self.table.bind("<ButtonRelease-1>", self.update_alignment)

        # Create the CalculatorFrame and place it in the left pane at row 7.
        # Styled as a visually distinct panel (soft warm white + brass
        # border) so it stands apart from the surrounding tracker panels.
        self.calculator_frame = CalculatorFrame(
            self.left_pane, bg="#F3EAD8",
            highlightbackground="#B08D57", highlightthickness=2, bd=0
        )
        self.calculator_frame.grid(row=7, column=0, columnspan=3, padx=5, pady=8, sticky="ew")

        # Create a horizontal separator
        separator = ttk.Separator(self.left_pane, orient="horizontal")
        separator.grid(row=8, column=0, columnspan=3, sticky="ew")

    def create_buttons(self):
        # Create "Create Custom" button (leftmost)
        create_custom_button = ttk.Button(self.left_pane, text="Create Custom", command=self.open_custom_row_dialog)
        create_custom_button.grid(row=5, column=1, pady=2, padx=2, sticky="w")

        # Create "Delete Row" button (middle)
        delete_row_button = ttk.Button(self.left_pane, text="Delete Row", command=self.delete_selected_rows)
        delete_row_button.grid(row=4, column=0, pady=2, padx=2, sticky="w")

        # Create "Add Entry" button (rightmost)
        add_entry_button = ttk.Button(self.left_pane, text="Add Entry", command=self.add_entry)
        add_entry_button.grid(row=4, column=1, pady=2, padx=2, sticky="w")

        # Create a horizontal separator
        separator = ttk.Separator(self.left_pane, orient="horizontal")
        separator.grid(row=6, column=0, columnspan=3, sticky="ew")

    def delete_selected_rows(self):
        selected_items = self.table.selection()

        for item in selected_items:
            values = self.table.item(item, "values")
            sn = int(values[0])  # Convert 'S/N' to an integer for comparison
            # Delete the corresponding entry from the JSON file
            self.delete_entry_from_json(sn)

        # Remove the row(s) from the Treeview
        for item in selected_items:
            self.table.delete(item)

        # Recalculate total overtime words and pay fresh from saved entries.
        # Because the total is always recomputed from translation_data.json,
        # there is no separate "subtract this row's overtime" step needed --
        # the deleted entry is simply no longer part of the sum.
        self.refresh_pay_calculations()

    def delete_entry_from_json(self, sn):
        # Load the existing data from the JSON file
        data = self._read_json("translation_data.json", [])

        # Find and remove the entry with the matching "S/N" key
        data = [entry for entry in data if entry.get('S/N') != sn]

        # Save the updated data back to the JSON file
        with open("translation_data.json", "w") as file:
            json.dump(data, file, indent=4)

    def update_overtime_and_total_pay_labels(self, overtime_pay, total_pay):
        # Update labels for "Overtime Pay" and "Total Pay" directly
        note = "  (Translation Page not set)" if not self.translation_page else ""
        self.overtime_pay_label.config(text=f"Overtime Pay: LE {overtime_pay:.2f}{note}")
        self.total_pay_label.config(text=f"Total Pay: LE {total_pay:.2f}")

    def update_total_and_overtime_words(self):
        """
        Calculate the overtime words for the entry currently being typed in
        the data-entry form, and update the Overtime Words display field.
        This no longer touches the app-wide total_overtime_words figure --
        that figure is now always recalculated fresh from saved entries
        (see recalculate_total_overtime_words), so there is nothing to
        increment here.
        """
        # Load the data from the JSON file (including "Daily Quota")
        self.load_salary_insurance_data()

        # Get the user's input for Total Words
        total_words_str = self.total_words_entry.get()

        # Safely convert total_words to integer for calculation, defaulting to 0 if empty or invalid
        try:
            total_words_for_calc = int(total_words_str) if total_words_str.strip() else 0
        except ValueError:
            messagebox.showerror("Input Error", "Total Words must be a valid number (or left empty).")
            self.overtime_words_var.set("") # Clear the overtime words if input is invalid
            return # Exit function if input is invalid

        overtime_words_calc = max(total_words_for_calc - self.daily_quota, 0)

        # Set overtime_words_var to blank if total_words_str was blank, otherwise use calculated value
        if not total_words_str.strip():
            self.overtime_words_var.set("")
        else:
            self.overtime_words_var.set(str(overtime_words_calc))  # Update the Overtime Words entry

    def refresh_pay_calculations(self):
        """
        Reload saved rates, recalculate total overtime words fresh from saved
        entries, then recompute and display every pay-related label. Call
        this after any add/edit/delete/custom-entry/save operation instead of
        manually adjusting a stored running total.
        """
        self.load_salary_insurance_data()
        self.recalculate_total_overtime_words()

        if self.translation_page != 0:
            overtime_pay = (self.total_overtime_words / self.translation_page) * self.overtime_hourly_rate
        else:
            overtime_pay = 0
        total_pay = self.basic_salary + self.social_insurance + overtime_pay

        self.update_salary_labels()
        self.update_overtime_and_total_pay_labels(overtime_pay, total_pay)
        return overtime_pay, total_pay

    def add_entry(self):
        # Get data from the entry widgets
        date = self.date_var.get()
        file_name = self.file_name_text.get()
        total_words_str = self.total_words_entry.get() # Keep as string for saving
        remarks = self.remarks_entry.get()

        # Calculate Overtime Words based on Total Words (now safely converted for calculation only)
        # This method now handles the calculation and updates self.overtime_words_var
        self.update_total_and_overtime_words() 

        # Get the overtime words as a string for saving (can be blank or a number)
        overtime_words_to_save = self.overtime_words_var.get()

        # Insert data into the table with the appropriate alignment tag
        # S/N is derived from the highest S/N saved so far, not the current
        # row count, so it can't collide with an existing row after deletions
        sn = self.get_next_sn()
        tag_name = self.alignment_var.get() + "_align"
        self.table.insert("", "end", values=(sn, date, file_name, total_words_str, overtime_words_to_save, remarks), tags=(tag_name,))

        # Save data to a JSON file
        # Pass total_words_str and overtime_words_to_save directly (can be blank strings)
        self.save_to_json(sn, date, file_name, total_words_str, remarks, overtime_words_to_save, "Daily")

        # Recalculate total overtime words and pay fresh from saved entries
        self.refresh_pay_calculations()

        # Clear the data entry widgets
        self.date_var.set("")
        self.file_name_text.delete(0, tk.END)
        self.total_words_entry.delete(0, tk.END)
        self.remarks_entry.delete(0, tk.END)

    def save_to_json(self, sn, date, file_name, total_words, remarks, overtime_words, entry_type, no_of_days=None):
        # Load existing data from the JSON file, if it exists
        data = self._read_json("translation_data.json", [])

        # Append the new entry
        new_entry = {
            "S/N": sn,
            "Date": date,
            "File Name": file_name,
            "Total Words": total_words, # Can be blank string or number
            "Overtime Words": overtime_words, # Can be blank string or number
            "Remarks": remarks,
            "EntryType": entry_type
        }
        if no_of_days is not None:
            new_entry["No. of Days"] = no_of_days # Add this only for range entries

        data.append(new_entry)

        # Save the updated data to the JSON file
        with open("translation_data.json", "w") as file:
            json.dump(data, file, indent=4)

    def load_table_data_from_json(self):
        data = self._read_json("translation_data.json", [])

        for entry in data:
            sn = entry.get("S/N", "")
            date = entry.get("Date", "")
            file_name = entry.get("File Name", "")
            total_words = entry.get("Total Words", "")
            overtime_words = entry.get("Overtime Words", "")
            remarks = entry.get("Remarks", "")
            # entry_type = entry.get("EntryType", "Daily") # Not directly displayed in Treeview, but useful internally

            # Insert the data into the table
            tag_name = self.alignment_var.get() + "_align"
            self.table.insert("", "end", values=(sn, date, file_name, total_words, overtime_words, remarks), tags=(tag_name,))

    def recalculate_total_overtime_words(self):
        """
        Recompute total overtime words fresh by summing the "Overtime Words"
        field across every entry currently saved in translation_data.json.
        This replaces the old approach of maintaining a separately stored
        running total (total_overtime_words.json), which had to be manually
        incremented/decremented on every add/edit/delete and could drift out
        of sync if any single call site got the bookkeeping wrong. Summing
        fresh from the source of truth each time means there is nothing to
        get out of sync.
        """
        data = self._read_json("translation_data.json", [])

        total = 0
        for entry in data:
            overtime_str = entry.get("Overtime Words", "")
            if isinstance(overtime_str, str):
                overtime_str = overtime_str.strip()
                if overtime_str:
                    try:
                        total += int(float(overtime_str))
                    except ValueError:
                        pass
            elif isinstance(overtime_str, (int, float)):
                total += int(overtime_str)

        self.total_overtime_words = total
        return total

    def get_next_sn(self):
        """
        Determine the next Serial Number to use for a new entry by taking
        the highest S/N currently saved in translation_data.json and adding
        one. This avoids the old bug where S/N was derived from the current
        row count, which could produce duplicate S/N values after a row was
        deleted from the middle of the list.
        """
        data = self._read_json("translation_data.json", [])

        max_sn = 0
        for entry in data:
            try:
                sn_val = int(entry.get("S/N", 0))
                if sn_val > max_sn:
                    max_sn = sn_val
            except (TypeError, ValueError):
                pass
        return max_sn + 1

    def _report_corrupt_file(self, path, error):
        """
        Tell the user a data file could not be read, and keep a timestamped
        backup copy of it so its contents are never silently lost when the
        app later saves fresh data over the same filename. Reported once per
        file per session.
        """
        if not hasattr(self, "_reported_corrupt"):
            self._reported_corrupt = set()
        if path in self._reported_corrupt:
            return
        self._reported_corrupt.add(path)

        stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
        backup_path = f"{path}.corrupt_{stamp}.bak"
        try:
            shutil.copy2(path, backup_path)
            backup_note = f"A backup copy of the damaged file was saved as:\n{backup_path}"
        except OSError:
            backup_note = "A backup copy of the damaged file could not be created."

        messagebox.showerror(
            "Data File Problem",
            f"'{path}' could not be read ({error}).\n\n{backup_note}\n\n"
            "The app will continue as if this file were empty."
        )

    def _read_json(self, path, default):
        """
        Read a JSON data file. A missing file returns `default`. A file that
        is unreadable or has the wrong structure (e.g. not a list when a
        list is expected) is reported and backed up, then `default` is
        returned instead of crashing the app.
        """
        try:
            with open(path, "r") as file:
                data = json.load(file)
            if not isinstance(data, type(default)):
                raise ValueError("unexpected file structure")
            return data
        except FileNotFoundError:
            return default
        except ValueError as e:  # includes json.JSONDecodeError
            self._report_corrupt_file(path, e)
            return default

    @staticmethod
    def _fmt_count(value):
        """Show whole numbers without a trailing .0 (e.g. 120.0 -> 120)."""
        try:
            number = float(value)
        except (TypeError, ValueError):
            return str(value)
        return str(int(number)) if number.is_integer() else str(number)

    def load_salary_insurance_data(self):
        data = self._read_json("salary_insurance_data.json", {})
        try:
            self.basic_salary = float(data.get("Basic Salary", 0))
            self.social_insurance = float(data.get("Social Insurance", 0))
            self.overtime_hourly_rate = float(data.get("Overtime Page Rate", 0))
            self.daily_quota = int(data.get("Daily Quota", 0))
            self.translation_page = float(data.get("Translation Page", 0))
        except (ValueError, TypeError) as e:
            self._report_corrupt_file("salary_insurance_data.json", e)
            self.basic_salary = 0
            self.social_insurance = 0
            self.overtime_hourly_rate = 0
            self.daily_quota = 0
            self.translation_page = 0

    def create_labels(self):
        # Create the "Overtime Pay" and "Total Pay" labels once; their text
        # is always filled/updated by refresh_pay_calculations, so there is
        # a single place that decides what these labels say.
        self.overtime_pay_label = ttk.Label(self.left_pane, text="")
        self.total_pay_label = ttk.Label(self.left_pane, text="")

        self.overtime_pay_label.grid(row=25, column=0, columnspan=3, pady=5, padx=5, sticky="w")
        self.total_pay_label.grid(row=26, column=0, columnspan=3, pady=5, padx=5, sticky="w")

        separator = ttk.Separator(self.left_pane, orient="horizontal")
        separator.grid(row=24, column=0, columnspan=3, sticky="ew")

        separator = ttk.Separator(self.left_pane, orient="horizontal")
        separator.grid(row=27, column=0, columnspan=3, sticky="ew")

        self.refresh_pay_calculations()

    def on_return_in_remarks(self, event):
        # Trigger the "Add Entry" functionality when Enter/Return is pressed in the Remarks widget
        if event.keysym == "Return":
            self.add_entry()

    def clear_all_data(self):
        # Confirm user's intention
        confirmation = messagebox.askyesno("Confirmation", "Are you sure you want to delete all data?")

        if confirmation:
            # Confirm user's intention to delete Pay Data
            delete_pay_data = messagebox.askyesno("Delete Pay Data", "Do you want to delete Pay Data (Basic Salary, Social, etc.) as well?")

            # Paths to JSON files
            translation_data_path = "translation_data.json"
            pay_data_path = "salary_insurance_data.json"

            # Delete the translation data file if it exists. There is no
            # separate total_overtime_words.json anymore -- overtime is
            # always recalculated fresh from translation_data.json.
            if os.path.exists(translation_data_path):
                os.remove(translation_data_path)

            # Refresh the Treeview
            for item in self.table.get_children():
                self.table.delete(item)

            # Recalculate overtime pay and total pay fresh (translation_data.json
            # is gone, so this will correctly compute a total of 0)
            self.refresh_pay_calculations()

            if delete_pay_data:
                if os.path.exists(pay_data_path):
                    os.remove(pay_data_path)
                # Update left pane labels to reflect cleared pay data
                self.load_salary_insurance_data() # Reload defaults
                self.update_left_pane_labels() # Refresh salary/insurance labels on screen
                self.refresh_pay_calculations() # Refresh overtime/total pay labels too

            messagebox.showinfo("Data Cleared", "All data has been deleted successfully.")

    def update_left_pane_labels(self):
        # Labels are created once and only have their text updated.
        self.refresh_pay_calculations()

    # --- Weekend configuration ---
    # Which days count as "weekend" is configurable (button: "Set Weekend")
    # rather than hardcoded, since this has already changed once (Fri/Sat ->
    # Thu/Fri) and may change again. Stored separately from pay data so it
    # survives "Delete All Data" -> "Delete Pay Data too" operations.
    # date.weekday() convention: Monday=0 ... Sunday=6

    WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]

    def load_weekend_days(self):
        data = self._read_json("weekend_settings.json", {})
        days = data.get("Weekend Days", [4, 5])  # default Friday+Saturday

        # Validate: must be a list of ints in range 0-6
        if not isinstance(days, list) or not all(isinstance(d, int) and 0 <= d <= 6 for d in days):
            days = [4, 5]

        self.weekend_days = days
        return days

    def save_weekend_days(self, days):
        with open("weekend_settings.json", "w") as file:
            json.dump({"Weekend Days": days}, file, indent=4)
        self.weekend_days = days

    def is_weekend(self, date):
        weekend_days = getattr(self, "weekend_days", None)
        if weekend_days is None:
            weekend_days = self.load_weekend_days()
        return date.weekday() in weekend_days

    def compute_effective_date_strings(self):
        """
        Walk the current Treeview rows in order and return a list of
        "effective" date strings, one per row -- a blank Date/Date Range
        cell inherits the nearest preceding row's stated date, since that's
        how the table is meant to be read (a stated date applies to every
        entry underneath it until a new one is given). Used by both the
        row background coloring and the weekend font-color logic, so both
        agree on which rows count as belonging to a weekend date.
        """
        effective_dates = []
        current = None
        for row_id in self.table.get_children():
            values = self.table.item(row_id, "values")
            date_str = values[1]
            if date_str:
                current = date_str
            effective_dates.append(current)
        return effective_dates

    def compute_report_row_colors(self, weekend_color, weekday_shades):
        """
        Decide a background color for each current Treeview row, in order:
          - Uses the effective (carried-forward) date per row from
            compute_effective_date_strings, so a blank-date row shares its
            owning date's treatment rather than being mistaken for a new
            date group.
          - A row whose effective date is a weekend day (or, for a range,
            contains any weekend day) gets the single reserved weekend
            accent color.
          - Otherwise, the row gets one of two alternating neutral shades,
            switching only when the effective date actually changes to a
            new stated date.
        Returns a list of colors, one per row, in the same order as
        self.table.get_children().
        """
        effective_dates = self.compute_effective_date_strings()
        colors = []
        last_date_group = None
        shade_index = 0

        for effective_date_str in effective_dates:
            row_is_weekend = self._date_field_is_weekend(effective_date_str)

            if row_is_weekend:
                colors.append(weekend_color)
                continue

            if effective_date_str != last_date_group:
                if last_date_group is not None:
                    shade_index = (shade_index + 1) % len(weekday_shades)
                last_date_group = effective_date_str

            colors.append(weekday_shades[shade_index])

        return colors

    def _date_field_is_weekend(self, date_str):
        """
        Determine whether a saved Date/Date Range string represents (or
        contains) a weekend day. Handles both single dates (dd/MM/yyyy)
        and range strings in either the compact ("09-10/07/2026") or full
        ("30/06/2026-05/07/2026") format saved by the range picker.
        """
        if not date_str:
            return False

        # Single date
        try:
            single_date = datetime.datetime.strptime(date_str, "%d/%m/%Y").date()
            return self.is_weekend(single_date)
        except ValueError:
            pass

        # Range: reuse the same parser used for auto-filling No. of Days,
        # then check every day in the range
        try:
            text = date_str.strip()
            if re.match(r"^\d{1,2}-\d{1,2}/\d{1,2}/\d{4}$", text):
                left, rest = text.split("-", 1)
                day2, month, year = rest.split("/")
                start = datetime.date(int(year), int(month), int(left))
                end = datetime.date(int(year), int(month), int(day2))
            elif re.match(r"^\d{1,2}/\d{1,2}/\d{4}-\d{1,2}/\d{1,2}/\d{4}$", text):
                left, right = text.split("-", 1)
                d1, m1, y1 = left.split("/")
                d2, m2, y2 = right.split("/")
                start = datetime.date(int(y1), int(m1), int(d1))
                end = datetime.date(int(y2), int(m2), int(d2))
            else:
                return False

            current = start
            while current <= end:
                if self.is_weekend(current):
                    return True
                current += datetime.timedelta(days=1)
            return False
        except (ValueError, IndexError):
            return False

    def open_set_weekend_dialog(self):
        weekend_days = getattr(self, "weekend_days", None)
        if weekend_days is None:
            weekend_days = self.load_weekend_days()

        dialog = tk.Toplevel(self.root)
        dialog.title("Set Weekend")
        dialog.configure(bg=self.PANEL_BG)

        ttk.Label(dialog, text="Select which day(s) count as the weekend:").grid(
            row=0, column=0, columnspan=2, padx=10, pady=(10, 5), sticky="w"
        )

        check_vars = []
        for i, name in enumerate(self.WEEKDAY_NAMES):
            var = tk.BooleanVar(value=(i in weekend_days))
            check_vars.append(var)
            ttk.Checkbutton(dialog, text=name, variable=var).grid(
                row=1 + i, column=0, padx=15, pady=2, sticky="w"
            )

        def on_save():
            selected = [i for i, var in enumerate(check_vars) if var.get()]
            if not selected:
                messagebox.showwarning("Input Error", "Please select at least one weekend day.")
                return
            self.save_weekend_days(selected)
            dialog.destroy()
            messagebox.showinfo("Saved", "Weekend setting saved. It will apply to newly generated reports.")

        save_btn = ttk.Button(dialog, text="Save", command=on_save)
        save_btn.grid(row=1 + len(self.WEEKDAY_NAMES), column=0, pady=10, padx=15, sticky="w")

    def generate_word(self):
        # Create a new Word document from the template. If the template is
        # missing or cannot be opened, warn once and carry on with a plain
        # blank document so the report can still be generated.
        template_path = "SOA_template.docx"
        try:
            doc = Document(template_path)
        except Exception as e:
            if not os.path.isfile(template_path):
                reason = f"{template_path} was not found in the application folder"
            else:
                reason = f"{template_path} could not be opened ({e})"
            messagebox.showwarning(
                "Word Template Not Available",
                f"{reason}, so a plain blank document will be used instead.\n\n"
                "The statement will have the same content, but without any letterhead, "
                "header/footer, or page formatting that the template provides."
            )
            doc = Document()

        # Set the default save location to the desktop
        default_save_location = os.path.expanduser("~/Desktop")

        # Prompt the user to choose the save location
        save_location = filedialog.asksaveasfilename(
            initialdir=default_save_location,
            defaultextension=".docx",
            filetypes=[("Word Document", "*.docx")],
            initialfile="Statement of Account",
            title="Save Word Document"
        )

        if save_location:
            try:
                # Load current salary/insurance data to ensure latest values are used
                self.load_salary_insurance_data()

                # Add Basic Salary, Social Insurance, Overtime Pay, and Total Pay
                basic_salary_label = doc.add_paragraph("Basic Salary:")
                basic_salary_label.runs[0].bold = True
                basic_salary_label.runs[0].font.size = Pt(12)
                basic_salary_label.add_run(f" LE {self.basic_salary:.2f}")

                social_insurance_label = doc.add_paragraph("Social Insurance:")
                social_insurance_label.runs[0].bold = True
                social_insurance_label.runs[0].font.size = Pt(12)
                social_insurance_label.add_run(f" LE {self.social_insurance:.2f}")

                overtime_pay_label = doc.add_paragraph("Overtime Pay:")
                overtime_pay_label.runs[0].bold = True
                overtime_pay_label.runs[0].font.size = Pt(12)
                overtime_pay_label.add_run(f" LE {self.calculate_overtime_pay():.2f}")

                total_pay_label = doc.add_paragraph("Total Pay:")
                total_pay_label.alignment = WD_ALIGN_PARAGRAPH.RIGHT
                total_pay_label.runs[0].bold = True
                total_pay_label.runs[0].font.size = Pt(12)
                total_pay_label.runs[0].font.color.rgb = RGBColor(136, 50, 48)  # Replace with your preferred RGB color
                total_pay_label.add_run(f" LE {self.calculate_total_pay():.2f}")

                # Add an empty line (paragraph)
                doc.add_paragraph()
                
                # Define the column names and column widths
                column_names = ["Date", "File Name", "Total Words", "Overtime Words", "Remarks"]
                column_widths = [Pt(40), Pt(600), Pt(50), Pt(50), Pt(75)]

                # Create the separate table with headers
                table = doc.add_table(rows=1, cols=len(column_names))
                table.allow_autofit = False

                # Set the column widths and center-align the headers
                font_name = "Courier New"  # Replace with the actual font name
                font_size = Pt(12)  # Set your preferred font size
                font_color = RGBColor(136, 65, 6)  # Replace with your preferred RGB color

                # Set the column widths and left-align the headers
                for i, (name, width) in enumerate(zip(column_names, column_widths)):
                    table.columns[i].width = width
                    cell = table.cell(0, i)
                    cell.text = name
                    cell.paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.LEFT  # LEFT-align the text
                    cell.paragraphs[0].runs[0].font.size = font_size  # Set the font size for the headers
                    cell.paragraphs[0].runs[0].font.name = font_name  # Set the font name for the headers
                    cell.paragraphs[0].runs[0].font.color.rgb = font_color  # Set the font color for the headers

                # Add the table with data from Treeview in odd-numbered rows
                # Re-create table for data rows to ensure proper structure
                data_table = doc.add_table(rows=0, cols=5) # Start with 0 rows
                data_table.autofit = False
                data_table.allow_autofit = False

                data_table.columns[0].width = Pt(40)
                data_table.columns[1].width = Pt(600)
                data_table.columns[2].width = Pt(50)
                data_table.columns[3].width = Pt(50)
                data_table.columns[4].width = Pt(75)

                def set_cell_background(cell, rgb_color_obj):
                    shading_elm = OxmlElement('w:shd')
                    shading_elm.set(qn('w:fill'), '%02X%02X%02X' % (
                        rgb_color_obj[0], rgb_color_obj[1], rgb_color_obj[2]
                    ))
                    cell._tc.get_or_add_tcPr().append(shading_elm)

                # Precompute each row's background color: weekend rows get
                # one consistent accent color, weekday rows alternate
                # between two neutral shades as the calendar date changes.
                row_colors = self.compute_report_row_colors(
                    (self.word_weekend_color[0], self.word_weekend_color[1], self.word_weekend_color[2]),
                    [(c[0], c[1], c[2]) for c in self.word_weekday_shades]
                )
                # Effective (carried-forward) date per row, so a blank-date
                # row is correctly recognized as belonging to a weekend
                # date when its owning row's date is a weekend day.
                effective_dates = self.compute_effective_date_strings()

                # Iterate through all rows in the Treeview
                for row_index, row_id in enumerate(self.table.get_children()):
                    values = self.table.item(row_id, "values")
                    current_bg_color = row_colors[row_index]
                    is_weekend_date = self._date_field_is_weekend(effective_dates[row_index])

                    cells = data_table.add_row().cells

                    # Iterate through the columns of the Treeview row
                    # values[0] is S/N, so start from values[1]
                    for i, column_data in enumerate(values[1:]):  
                        # Reshape the Arabic text
                        column_data_reshaped = arabic_reshaper.reshape(clean_bidi(column_data)) # Ensure string conversion
                        # Apply bidi algorithm for correct rendering
                        column_data_display = get_display(column_data_reshaped)
                        cells[i].text = column_data_display
                        cells[i].paragraphs[0].runs[0].font.size = Pt(12)
                        cells[i].paragraphs[0].runs[0].font.name = "Sakkal Majalla"

                        set_cell_background(cells[i], current_bg_color)

                        if is_weekend_date:
                            # Change the font color and make it bold for configured weekend days
                            cell_run = cells[i].paragraphs[0].runs[0]
                            cell_run.font.color.rgb = RGBColor(169, 80, 7)
                            cell_run.bold = True

                # LEFT-align the entire table
                data_table.alignment = WD_ALIGN_PARAGRAPH.LEFT

                # Save the Word document
                doc.save(save_location)
                messagebox.showinfo("Success", "Report generated successfully!")
            except Exception as e:
                messagebox.showerror("Error", f"Failed to save Word document: {e}\n"
                                     "Please check if the file is open or if you have write permissions.")


    def calculate_overtime_pay(self):
        # Calculate "Overtime Pay" based on the current data
        # Ensure latest total_overtime_words is recalculated fresh from
        # saved entries, and latest rates are loaded
        self.recalculate_total_overtime_words()
        self.load_salary_insurance_data() # Ensure latest rates are loaded

        try:
            if self.translation_page == 0:
                return 0
            overtime_pay = (self.total_overtime_words / self.translation_page) * self.overtime_hourly_rate
            return overtime_pay
        except ZeroDivisionError:
            # Handle the case where translation_page is zero to prevent division by zero
            return 0

    def calculate_total_pay(self):
        # Calculate "Total Pay" based on the current data
        self.load_salary_insurance_data() # Ensure latest rates are loaded
        overtime_pay = self.calculate_overtime_pay()
        total_pay = self.basic_salary + self.social_insurance + overtime_pay
        return total_pay

    def _register_pdf_fonts(self, pdf):
        """
        Register the report fonts under the names generate_pdf uses. For each
        font, try in order: (1) the bundled file in fonts/, (2) a matching
        Windows system font that supports Arabic, (3) a built-in PDF core
        font (no Arabic). If anything had to be substituted, warn the user
        once and carry on -- the PDF is still generated.
        """
        win_fonts = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts")
        # (name, bundled file, Windows font files to try, core fallback, warn if substituted)
        font_specs = [
            ("Sakkal Majalla", "fonts/Sakkal_Majalla.ttf", ["majalla.ttf", "arial.ttf"], ("Helvetica", ""), True),
            ("Sakkal Majalla B", "fonts/Sakkal_Majalla_bold.ttf", ["majallab.ttf", "arialbd.ttf"], ("Helvetica", "B"), True),
            ("Courier New", "fonts/COUR.ttf", ["cour.ttf"], ("Courier", ""), False),  # registered but not used by the report
        ]

        pdf.core_font_map = {}
        substitutions = []
        for name, bundled, system_files, core, warn in font_specs:
            candidates = [bundled] + [os.path.join(win_fonts, f) for f in system_files]
            used = None
            for path in candidates:
                if not os.path.isfile(path):
                    continue
                try:
                    pdf.add_font(name, '', path, uni=True)
                    used = path
                    break
                except Exception:
                    continue  # unreadable/invalid font file: try the next candidate

            if used == bundled:
                continue
            if used:
                if warn:
                    substitutions.append(f"{name}: using {os.path.basename(used)} from Windows fonts")
            else:
                pdf.core_font_map[name] = core
                if warn:
                    substitutions.append(f"{name}: using built-in {core[0]} (Arabic text will appear as '?')")

        if substitutions:
            messagebox.showwarning(
                "PDF Fonts Not Found",
                "Some PDF fonts could not be found in the 'fonts' folder, so substitutes will be used:\n\n"
                + "\n".join(f"- {line}" for line in substitutions)
                + "\n\nThe PDF will still be generated, but it may look different."
            )

    def generate_pdf(self):
        pdf = FontFallbackFPDF()
        pdf.add_page()
        self._register_pdf_fonts(pdf)

        # Title "Statement of Account" centered
        pdf.set_font("Sakkal Majalla B", size=16)
        pdf.set_text_color(33, 88, 104)  # Set RGB color
        pdf.cell(0, 6, "Statement of Account", ln=True, align="C")
        pdf.ln(10)
        
        # Load current salary/insurance data to ensure latest values are used
        self.load_salary_insurance_data()

        # Add Basic Salary, Social Insurance, Overtime Pay, and Total Pay
        basic_salary_label_text = "Basic Salary: LE {:.2f}".format(self.basic_salary)
        social_insurance_label_text = "Social Insurance: LE {:.2f}".format(self.social_insurance)
        overtime_pay_label_text = "Overtime Pay: LE {:.2f}".format(self.calculate_overtime_pay())
        total_pay_label_text = "Total Pay: LE {:.2f}".format(self.calculate_total_pay())
        
        pdf.set_font("Sakkal Majalla B", size=12) # Font for total pay
        pdf.set_text_color(136, 50, 48) # Specific color for total pay
        pdf.cell(0, 6, total_pay_label_text, ln=True, align="R")
        
        pdf.set_font("Sakkal Majalla", size=10) # Font for other pay details
        pdf.set_text_color(169, 80, 7)  # Set RGB color
        pdf.cell(200, 6, txt=basic_salary_label_text, ln=True)
        pdf.cell(200, 6, txt=social_insurance_label_text, ln=True)
        pdf.cell(200, 6, txt=overtime_pay_label_text, ln=True)
        pdf.ln(10)
        
        # Define the column names and column widths
        column_names = ["Date", "File Name", "Total Words", "Overtime Words", "Remarks"]

        # Define font styles and colors for the first header block and the second block
        first_block_font_style = "Sakkal Majalla B"
        first_block_font_color = (192, 80, 77)  # Adjust RGB color as needed
        second_block_font_style = "Sakkal Majalla"
        second_block_font_color = (0, 0, 0)  # Adjust RGB color as needed

        # Define cell widths for each column
        cell_widths = [20, 90, 30, 30, 40]  # Adjust the widths as needed

        # Loop through the column names for the first header block
        for i, name in enumerate(column_names):
            pdf.set_font(first_block_font_style, size=12)  # Set the font style for the first block
            pdf.set_text_color(*first_block_font_color)  # Set the font color for the first block
            pdf.cell(cell_widths[i], 10, name, 'B')  # Adjust the cell width and height as needed
        pdf.ln()

        # Define a function to check if a new page is needed
        def check_new_page():
            if pdf.get_y() > 270:  # Adjust the vertical threshold for a new page
                pdf.add_page()
                # Re-add headers on new page
                for i, name in enumerate(column_names):
                    pdf.set_font(first_block_font_style, size=12)
                    pdf.set_text_color(*first_block_font_color)
                    pdf.cell(cell_widths[i], 10, name, 'B')
                pdf.ln()
                

        # Precompute each row's background color: weekend rows get one
        # consistent accent color, weekday rows alternate between two
        # neutral shades as the calendar date changes.
        row_colors = self.compute_report_row_colors(self.pdf_weekend_color, self.pdf_weekday_shades)
        # Effective (carried-forward) date per row, so a blank-date row is
        # correctly recognized as belonging to a weekend date when its
        # owning row's date is a weekend day.
        effective_dates = self.compute_effective_date_strings()

        # Loop through the rows from your Treeview for the second block
        for row_index, row_id in enumerate(self.table.get_children()):
            # Check if a new page is needed
            check_new_page()
            values = self.table.item(row_id, "values")
            current_bg_color = row_colors[row_index]
            is_weekend_date = self._date_field_is_weekend(effective_dates[row_index])

            # values[0] is S/N, so iterate from values[1]
            for i, column_data in enumerate(values[1:]):  
                pdf.set_font(second_block_font_style, size=10)  # Set the font style for the second block

                # Check if the text is in Arabic
                if re.search(r'[\u0600-\u06FF]+', str(column_data)): # Ensure column_data is string
                    # Reshape the Arabic text
                    column_data_reshaped = arabic_reshaper.reshape(clean_bidi(column_data))
                    # Apply bidi algorithm for correct rendering
                    column_data_display = get_display(column_data_reshaped)
                else:
                    column_data_display = str(column_data) # Convert to string for non-Arabic data

                if is_weekend_date:
                    pdf.set_text_color(169, 80, 7)  # Set RGB color to (169, 80, 7) for weekends
                    pdf.set_font("Sakkal Majalla B")
                else:
                    pdf.set_text_color(*second_block_font_color)  # Set the font color for the second block

                # --- NEW: Set fill color and draw cell with fill ---
                pdf.set_fill_color(*current_bg_color)
                pdf.cell(cell_widths[i], 6, column_data_display, border=0, fill=True)  # Adjust the cell width and height as needed
                # --- END NEW ---
            pdf.ln()

        # Prompt the user for the save location
        default_save_location = os.path.expanduser("~/Desktop")
        save_location = filedialog.asksaveasfilename(
            initialdir=default_save_location,
            defaultextension=".pdf",
            filetypes=[("PDF Document", "*.pdf")],
            initialfile="Statement of Account",
            title="Save PDF Document"
        )

        if save_location:
            pdf.output(save_location)
            messagebox.showinfo("Success", "PDF generated successfully!")
            
    def on_table_click(self, event):
        """
        Clear the Treeview's current row selection when the click lands on
        empty space (below/around the rows, or on the heading), so the
        teal selection highlight doesn't stay stuck on the last-selected
        row indefinitely. identify_row returns an empty string when the
        click y-coordinate doesn't correspond to any actual row.
        """
        clicked_row = self.table.identify_row(event.y)
        if not clicked_row:
            self.table.selection_remove(*self.table.selection())

    def edit_selected_row(self, event):
        # Get the selected row's Serial Number (S/N)
        selected_item = self.table.selection()
        if selected_item:
            selected_sn = int(self.table.item(selected_item, "values")[0])
            print("Selected S/N:", selected_sn)  # For debugging

            # Retrieve data for the selected row
            selected_data = self.get_data_by_sn(selected_sn)

            # Open the edit dialog with pre-populated values
            self.open_edit_dialog(selected_data)

    def get_data_by_sn(self, sn):
        # Load the existing data from the JSON file
        data = self._read_json("translation_data.json", [])

        # Find the entry with the matching S/N and return its data
        for entry in data:
            if entry.get("S/N") == sn:
                return entry

        return None

    def _bind_dialog_enter(self, window, default_button, *fields):
        """Enter anywhere in a dialog presses its main button; on a focused button it presses that button instead."""
        def on_enter(event):
            widget = event.widget
            is_button = hasattr(widget, "winfo_class") and widget.winfo_class() in ("TButton", "Button")
            (widget if is_button else default_button).invoke()
            return "break"
        window.bind("<Return>", on_enter)
        window.bind("<KP_Enter>", on_enter)
        for field in fields:  # native fields get Enter from Windows, not from Tk, so they are bound directly
            field.bind("<Return>", on_enter)
            field.bind("<KP_Enter>", on_enter)

    def open_edit_dialog(self, selected_data):
        # Create a pop-up window/dialog with entry widgets for editing
        edit_window = tk.Toplevel(self.root)
        edit_window.title("Edit Row")
        edit_window.configure(bg=self.PANEL_BG)

        # Determine if it's a "Range" entry to show appropriate fields
        entry_type = selected_data.get("EntryType", "Daily")

        # Common fields for both types
        popup_file_name_label = ttk.Label(edit_window, text="File Name:", background=edit_window.cget("background"))
        popup_file_name_label.grid(row=1, column=0, pady=5, padx=5, sticky="w")
        popup_file_name_var = tk.StringVar(value=selected_data.get("File Name", ""))
        popup_file_name_entry = make_text_entry(edit_window, textvariable=popup_file_name_var, width=60)
        popup_file_name_entry.grid(row=1, column=1, padx=5, sticky="w")
        popup_file_name_entry.bind("<Button-3>", self.show_context_menu)  # right-click Copy/Cut/Paste

        popup_total_words_label = ttk.Label(edit_window, text="Total Words:", background=edit_window.cget("background"))
        popup_total_words_label.grid(row=2, column=0, pady=5, padx=5, sticky="w")
        popup_total_words_var = tk.StringVar(value=selected_data.get("Total Words", ""))
        popup_total_words_entry = ttk.Entry(edit_window, textvariable=popup_total_words_var)
        popup_total_words_entry.grid(row=2, column=1, padx=5, sticky="w")
        popup_total_words_entry.bind("<Button-3>", self.show_context_menu)  # right-click Copy/Cut/Paste

        popup_remarks_label = ttk.Label(edit_window, text="Remarks:", background=edit_window.cget("background"))
        popup_remarks_label.grid(row=3, column=0, pady=5, padx=5, sticky="w")
        popup_remarks_var = tk.StringVar(value=selected_data.get("Remarks", ""))
        popup_remarks_entry = make_text_entry(edit_window, textvariable=popup_remarks_var)
        popup_remarks_entry.grid(row=3, column=1, padx=5, sticky="w")
        popup_remarks_entry.bind("<Button-3>", self.show_context_menu)  # right-click Copy/Cut/Paste

        # Fields specific to entry type
        if entry_type == "Daily":
            popup_date_label = ttk.Label(edit_window, text="Date:", background=edit_window.cget("background"))
            popup_date_label.grid(row=0, column=0, pady=5, padx=5, sticky="w")
            popup_date_var = tk.StringVar(value=selected_data.get("Date", ""))
            popup_date_entry = ttk.Entry(edit_window, textvariable=popup_date_var)
            popup_date_entry.grid(row=0, column=1, padx=5, sticky="w")
            popup_date_entry.bind("<Button-3>", self.show_context_menu)  # right-click Copy/Cut/Paste
            
            # Pass None for custom_no_of_days_var as it's not applicable
            popup_save_button = ttk.Button(edit_window, text="Update Row", command=lambda: self.save_updated_data(
                selected_data, popup_date_var.get(), None, popup_file_name_var.get(), 
                popup_total_words_var.get(), popup_remarks_var.get(), edit_window, entry_type))
            popup_save_button.grid(row=4, column=0, columnspan=2, pady=10)

        elif entry_type == "Range":
            popup_date_range_label = ttk.Label(edit_window, text="Date Range:", background=edit_window.cget("background"))
            popup_date_range_label.grid(row=0, column=0, pady=5, padx=5, sticky="w")
            popup_date_range_var = tk.StringVar(value=selected_data.get("Date", "")) # Reusing 'Date' field for Date Range
            popup_date_range_entry = ttk.Entry(edit_window, textvariable=popup_date_range_var)
            popup_date_range_entry.grid(row=0, column=1, padx=5, sticky="w")
            popup_date_range_entry.bind("<Button-3>", self.show_context_menu)  # right-click Copy/Cut/Paste

            popup_no_of_days_label = ttk.Label(edit_window, text="No. of Days:", background=edit_window.cget("background"))
            popup_no_of_days_label.grid(row=4, column=0, pady=5, padx=5, sticky="w") # New row
            popup_no_of_days_var = tk.StringVar(value=selected_data.get("No. of Days", "")) # Stored in JSON
            popup_no_of_days_entry = ttk.Entry(edit_window, textvariable=popup_no_of_days_var)
            popup_no_of_days_entry.grid(row=4, column=1, padx=5, sticky="w") # New row
            popup_no_of_days_entry.bind("<Button-3>", self.show_context_menu)  # right-click Copy/Cut/Paste

            popup_save_button = ttk.Button(edit_window, text="Update Row", command=lambda: self.save_updated_data(
                selected_data, popup_date_range_var.get(), popup_no_of_days_var.get(), popup_file_name_var.get(), 
                popup_total_words_var.get(), popup_remarks_var.get(), edit_window, entry_type))
            popup_save_button.grid(row=5, column=0, columnspan=2, pady=10) # Adjusted row

        if entry_type in ("Daily", "Range"):
            self._bind_dialog_enter(edit_window, popup_save_button, popup_file_name_entry, popup_remarks_entry)

    def save_updated_data(self, selected_data, date_val, no_of_days_val, file_name_val, total_words_val, remarks_val, edit_window, entry_type):
        try:
            # 1. Use the newly entered or already existing total words to calculate overtime words
            total_words_str = total_words_val # Keep as string for saving

            total_words_for_calc = 0
            if total_words_str.strip():
                try:
                    total_words_for_calc = int(total_words_str)
                except ValueError:
                    messagebox.showerror("Input Error", "Total Words must be a valid number (or left empty).")
                    edit_window.destroy()
                    return

            overtime_words_after_edit_calc = 0
            if entry_type == "Daily":
                overtime_words_after_edit_calc = max(total_words_for_calc - self.daily_quota, 0)
            elif entry_type == "Range":
                no_of_days = 0
                if no_of_days_val and no_of_days_val.strip():
                    try:
                        no_of_days = int(no_of_days_val)
                    except ValueError:
                        messagebox.showerror("Input Error", "No. of Days must be a valid number (or left empty) for range entries.")
                        edit_window.destroy()
                        return
                
                effective_quota = self.daily_quota * no_of_days
                overtime_words_after_edit_calc = max(total_words_for_calc - effective_quota, 0)
                selected_data["No. of Days"] = no_of_days_val # Update No. of Days for range entry

            # Determine overtime_words_after_edit for saving (blank or number string)
            overtime_words_after_edit_to_save = str(overtime_words_after_edit_calc) if total_words_str.strip() else ""

            # 2. Update the selected_data dictionary with the new values
            selected_data["Overtime Words"] = overtime_words_after_edit_to_save # Save as blank or number string
            selected_data["Date"] = date_val # For daily or date range string for range
            selected_data["File Name"] = file_name_val
            selected_data["Remarks"] = remarks_val
            selected_data["Total Words"] = total_words_val # Save as blank or number string

            # 3. Save the modified data back to translation_data.json
            self.save_updated_data_to_json(selected_data)

            # 4. Recalculate total overtime words and pay fresh from saved entries.
            # Because the saved entry now reflects the new value, the old
            # value is automatically excluded from the sum -- no separate
            # "subtract old, add new" bookkeeping step is needed anymore.
            self.refresh_pay_calculations()

            # 5. Refresh the Treeview to display the modified values
            self.refresh_treeview()

        except ValueError as e:
            # Handle the case where data is not valid
            messagebox.showerror("Input Error", f"Invalid data entered: {e}")
        except Exception as e:
            messagebox.showerror("Error", f"An unexpected error occurred: {e}")

        # Close the edit dialog
        edit_window.destroy()

    def save_updated_data_to_json(self, selected_data):
        # Load the existing data from "translation_data.json"
        data = self._read_json("translation_data.json", [])

        # Find and update the entry with the same S/N (Serial Number) in the data
        sn_to_update = selected_data["S/N"]
        for i, entry in enumerate(data):
            if entry.get("S/N") == sn_to_update:
                data[i] = selected_data # Update the entire dictionary
                break  # Exit the loop once the entry is updated

        # Save the updated data back to "translation_data.json"
        with open("translation_data.json", "w") as file:
            json.dump(data, file, indent=4)

    def refresh_treeview(self):
        # Clear the existing data in the Treeview
        for item in self.table.get_children():
            self.table.delete(item)

        # Repopulate the Treeview with updated data from your data source (JSON file)
        data = self._read_json("translation_data.json", [])

        for entry in data:
            # Ensure all expected keys are present, provide defaults if not
            sn = entry.get("S/N", "")
            date = entry.get("Date", "")
            file_name = entry.get("File Name", "")
            total_words = entry.get("Total Words", "")
            overtime_words = entry.get("Overtime Words", "")
            remarks = entry.get("Remarks", "")
            
            # Removed the conditional logic to append No. of Days to remarks for display

            self.table.insert("", "end", values=(sn, date, file_name, total_words, overtime_words, remarks))


    # NEW: Method to open the custom row dialog
    def open_custom_row_dialog(self):
        custom_window = tk.Toplevel(self.root)
        custom_window.title("Create Custom Range Entry")
        custom_window.configure(bg=self.PANEL_BG)

        # Labels and Entry widgets for custom row
        ttk.Label(custom_window, text="Date Range:").grid(row=0, column=0, pady=5, padx=5, sticky="w")
        custom_date_range_var = tk.StringVar()
        custom_date_range_picker = DateRangePickerEntry(
            custom_window, textvariable=custom_date_range_var,
            get_weekend_days=lambda: getattr(self, "weekend_days", [4, 5])
        )
        custom_date_range_picker.grid(row=0, column=1, padx=5, sticky="w")

        ttk.Label(custom_window, text="No. of Days:").grid(row=1, column=0, pady=5, padx=5, sticky="w")
        custom_no_of_days_entry = ttk.Entry(custom_window)
        custom_no_of_days_entry.grid(row=1, column=1, padx=5, sticky="w")
        custom_no_of_days_entry.bind("<Button-3>", self.show_context_menu) # Bind right-click

        # Auto-fill No. of Days whenever a range is picked from the calendar,
        # since the exact day count is now known from the selection itself.
        # The field stays editable in case the user wants to override it
        # (e.g. excluding a day within the range).
        def _on_range_var_changed(*_args):
            text = custom_date_range_var.get()
            days_count = self._count_days_in_range_text(text)
            if days_count is not None:
                custom_no_of_days_entry.delete(0, tk.END)
                custom_no_of_days_entry.insert(0, str(days_count))
        custom_date_range_var.trace_add("write", _on_range_var_changed)

        ttk.Label(custom_window, text="File Name (Project Name):").grid(row=2, column=0, pady=5, padx=5, sticky="w")
        custom_file_name_entry = make_text_entry(custom_window, width=40)
        custom_file_name_entry.grid(row=2, column=1, padx=5, sticky="w")
        custom_file_name_entry.bind("<Button-3>", self.show_context_menu) # Bind right-click

        ttk.Label(custom_window, text="Total Words (for Range):").grid(row=3, column=0, pady=5, padx=5, sticky="w")
        custom_total_words_entry = ttk.Entry(custom_window)
        custom_total_words_entry.grid(row=3, column=1, padx=5, sticky="w")
        custom_total_words_entry.bind("<Button-3>", self.show_context_menu) # Bind right-click

        ttk.Label(custom_window, text="Remarks:").grid(row=4, column=0, pady=5, padx=5, sticky="w")
        custom_remarks_entry = make_text_entry(custom_window, width=40)
        custom_remarks_entry.grid(row=4, column=1, padx=5, sticky="w")
        custom_remarks_entry.bind("<Button-3>", self.show_context_menu) # Bind right-click

        # Create Button
        create_button = ttk.Button(custom_window, text="Create", 
                                   command=lambda: self.add_custom_entry(
                                       custom_window,
                                       custom_date_range_var.get(),
                                       custom_no_of_days_entry.get(),
                                       custom_file_name_entry.get(),
                                       custom_total_words_entry.get(),
                                       custom_remarks_entry.get()
                                   ))
        create_button.grid(row=5, column=0, columnspan=2, pady=10)
        self._bind_dialog_enter(custom_window, create_button, custom_file_name_entry, custom_remarks_entry)

    def _count_days_in_range_text(self, text):
        """
        Given a range string in either compact ("09-10/07/2026") or full
        ("30/06/2026-05/07/2026") format, return the inclusive day count,
        or None if the text can't be parsed (e.g. free-typed text that
        doesn't match either pattern).
        """
        text = text.strip()
        if not text:
            return None
        try:
            if re.match(r"^\d{1,2}-\d{1,2}/\d{1,2}/\d{4}$", text):
                left, rest = text.split("-", 1)
                day2, month, year = rest.split("/")
                start = datetime.date(int(year), int(month), int(left))
                end = datetime.date(int(year), int(month), int(day2))
            elif re.match(r"^\d{1,2}/\d{1,2}/\d{4}-\d{1,2}/\d{1,2}/\d{4}$", text):
                left, right = text.split("-", 1)
                d1, m1, y1 = left.split("/")
                d2, m2, y2 = right.split("/")
                start = datetime.date(int(y1), int(m1), int(d1))
                end = datetime.date(int(y2), int(m2), int(d2))
            else:
                return None
            return (end - start).days + 1
        except (ValueError, IndexError):
            return None

    # NEW: Method to add a custom (range) entry
    def add_custom_entry(self, custom_window, date_range_str, no_of_days_str, file_name, total_words_str, remarks):
        try:
            # Safely convert no_of_days and total_words to integers for calculation, defaulting to 0 if empty or invalid
            no_of_days_for_calc = int(no_of_days_str) if no_of_days_str.strip() else 0
            total_words_for_calc = int(total_words_str) if total_words_str.strip() else 0

            self.load_salary_insurance_data() # Ensure daily_quota is loaded

            # Keep this check as a daily quota of 0 will lead to incorrect calculations for overtime
            if self.daily_quota == 0 and no_of_days_for_calc > 0: # Only warn if daily_quota is 0 AND days are specified
                messagebox.showwarning("Configuration Warning", "Daily Quota is 0. Overtime calculations might be affected if 'No. of Days' is greater than 0. Please set it in Basic Salary settings.")
                # Allow to proceed, but warn

            effective_quota = self.daily_quota * no_of_days_for_calc
            overtime_words_for_range_calc = max(total_words_for_calc - effective_quota, 0)

            # Determine overtime_words_for_range_to_save (blank or number string)
            overtime_words_for_range_to_save = str(overtime_words_for_range_calc) if total_words_str.strip() else ""

            # Save data to translation_data.json
            # S/N is derived from the highest S/N saved so far, not the
            # current row count, so it can't collide after deletions
            sn = self.get_next_sn()
            # Remarks are now saved as entered by the user, without "Days: X" prefix
            # Pass total_words_str and overtime_words_for_range_to_save directly (can be blank strings)
            self.save_to_json(sn, date_range_str, file_name, total_words_str, remarks, overtime_words_for_range_to_save, "Range", no_of_days_str)

            # Refresh Treeview
            self.refresh_treeview()

            # Recalculate total overtime words and pay fresh from saved entries
            self.refresh_pay_calculations()

            custom_window.destroy() # Close the pop-up
            messagebox.showinfo("Success", "Custom range entry added successfully!")

        except ValueError:
            # This will now only catch truly non-numeric input like "abc"
            messagebox.showerror("Input Error", "No. of Days and Total Words must be valid numbers (or left empty).")
        except Exception as e:
            messagebox.showerror("Error", f"An unexpected error occurred: {e}")

if __name__ == "__main__":
    root = tk.Tk()
    app = TranslationCalculatorApp(root)
    
    # Bind the "Return" key event in the Remarks widget to the on_return_in_remarks method
    app.remarks_entry.bind("<Return>", app.on_return_in_remarks)
    app.file_name_text.bind("<Return>", app.on_return_in_remarks)
    app.total_words_entry.bind("<Return>", app.on_return_in_remarks)
    
    root.mainloop()
