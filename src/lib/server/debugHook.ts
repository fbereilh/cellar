/**
 * The pdb debugger hook: Python injected at kernel start (`initKernel`). It does
 * two jobs, both on the stdlib `pdb.Pdb` class, found through the MRO, so IPython's
 * `Pdb` and ipykernel's `InterruptiblePdb` (what `pdb.set_trace()` and
 * `breakpoint()` use in a kernel) inherit them.
 *
 * 1. REPORT WHERE PDB STOPPED. While pdb waits at its prompt the kernel's shell
 *    channel is blocked in `input()`, so Cellar cannot run a probe to ask. The only
 *    way out of the kernel at that moment is iopub. So `preloop` (once per stop,
 *    after pdb has set up the frame) and `postcmd` (after every command that keeps
 *    pdb at its prompt, such as `p x` or `up`) open a `cellar.control` comm carrying
 *    `{op:'debug', ...}`: the frame's file, line, function and local variables,
 *    and pdb's prompt, so a stdin request with another prompt is known not to be pdb's.
 *    `kernel.ts` routes it to the running cell, after `parseDebugState` in
 *    `$lib/debugger` validates it. When pdb leaves its prompt for good
 *    (`set_continue` for `c`, `set_quit` for `q`), it sends `{op:'debug_end'}`, so
 *    the cell stops showing a stop that is over. The next stop reports again.
 *
 * 2. STEP THROUGH THE USER'S CODE ONLY. IPython runs each top-level statement of a
 *    cell as its own code object. Plain pdb therefore stops at a `--Return--` and a
 *    `--Call--` between two lines of a cell, and `next` past a statement walks into
 *    IPython's and traitlets' internals. So, while stepping:
 *    - a frame whose file is part of the Python install or of site-packages, or of
 *      Cellar's own startup code, is not a stop (`stop_here`). The frame that called `set_trace()` always is, so a
 *      `breakpoint()` placed inside a library still stops there. Breakpoints set
 *      with `b` are checked by pdb apart from this, so they still stop anywhere;
 *    - the return and call events of a cell's top-level statement are not stops;
 *    - when the cell ends, stepping ends (`post_run_cell`), so the next cell run
 *      does not stop at its first line. Breakpoints set with `b` stay, as in pdb.
 *
 * 3. MAKE `breakpoint()` OPEN PDB. ipykernel sets `sys.breakpointhook` to debugpy's,
 *    which stops only for an attached visual debugger client. Cellar has none, so
 *    the hook is set back to Python's default (`pdb.set_trace`) when it is debugpy's.
 *
 * "In the cell" means the frame's file is the running cell's own file: the file of
 * the `<module>` frame IPython's `run_code` executes. So a function the cell itself
 * defines counts, and a library frame or a function from another cell does not.
 *
 * Guarded end to end: a failure never reaches pdb and never breaks kernel
 * bring-up, and a second injection into the same process is a no-op.
 */
import { DEBUG_LOCALS_MAX } from '../debugger';

export const DEBUGGER_HOOK_CODE = `
def _cellar_install_debug_hook():
    try:
        import sys as _sys, os as _os, types as _types, reprlib as _reprlib, site as _site, pdb as _pdb
    except Exception:
        return
    _base = None
    for _c in getattr(_pdb.Pdb, '__mro__', ()):
        if getattr(_c, '__module__', None) == 'pdb' and _c.__name__ == 'Pdb':
            _base = _c
            break
    if _base is None or getattr(_base, '_cellar_debug_hook', False):
        return
    try:
        _ip = get_ipython()
    except Exception:
        _ip = None
    _repr = _reprlib.Repr()
    _repr.maxstring = 160
    _repr.maxother = 160
    _repr.maxlong = 60
    _skip = (_types.ModuleType, _types.FunctionType, _types.BuiltinFunctionType, type)
    _roots = set()
    for _p in (_sys.prefix, _sys.base_prefix, _sys.exec_prefix, _sys.base_exec_prefix):
        _roots.add(_os.path.realpath(_p))
    try:
        for _p in _site.getsitepackages() + [_site.getusersitepackages()]:
            _roots.add(_os.path.realpath(_p))
    except Exception:
        pass
    _roots = tuple(r.rstrip(_os.sep) + _os.sep for r in _roots if r)
    # This code's own file: every startup injection runs in this one exec, so its
    # functions (the DataFrame formatter, the dbutils shim, this hook) are never stops.
    _own = _sys._getframe().f_code.co_filename
    _lib_cache = {}
    def _is_lib(filename):
        hit = _lib_cache.get(filename)
        if hit is None:
            if filename.startswith('<'):
                hit = not filename.startswith('<ipython-input')
            else:
                hit = _os.path.realpath(filename).startswith(_roots)
            _lib_cache[filename] = hit
        return hit
    def _is_cell_top(frame):
        b = frame.f_back
        return frame.f_code.co_name == '<module>' and b is not None and b.f_code.co_name == 'run_code'
    def _cell_file(frame):
        f = frame
        while f is not None:
            if _is_cell_top(f):
                return f.f_code.co_filename
            f = f.f_back
        return None
    def _hidden_names():
        try:
            names = set(_ip.user_ns_hidden)
        except Exception:
            names = set()
        try:
            names.update(k for k, v in _ip.user_ns.items() if type(v).__name__.startswith('_Cellar'))
        except Exception:
            pass
        return names
    def _locals(dbg, frame):
        if _sys.version_info >= (3, 13):
            ns = frame.f_locals
        else:
            ns = getattr(dbg, 'curframe_locals', None)
            if ns is None:
                ns = frame.f_locals
        top = frame.f_code.co_name == '<module>'
        hidden = _hidden_names() if top and _ip is not None else set()
        out = []
        more = False
        for k in list(ns.keys()):
            if not isinstance(k, str) or k.startswith('_') or k in hidden:
                continue
            try:
                v = ns[k]
            except Exception:
                continue
            if top and isinstance(v, _skip):
                continue
            if len(out) >= ${DEBUG_LOCALS_MAX}:
                more = True
                break
            try:
                val = _repr.repr(v)
            except Exception:
                val = '<repr failed>'
            out.append({'name': k, 'type': type(v).__name__, 'value': val})
        return out, more
    def _send(data):
        try:
            from comm import create_comm as _cc
            c = _cc(target_name='cellar.control', data=data)
        except Exception:
            from ipykernel.comm import Comm as _Comm
            c = _Comm(target_name='cellar.control', data=data)
        try:
            c.close()
        except Exception:
            pass
    _active = []
    def _report(dbg):
        try:
            _active[:] = [dbg]
            frame = getattr(dbg, 'curframe', None)
            if frame is None:
                return
            locs, more = _locals(dbg, frame)
            name = frame.f_code.co_filename
            _send({'op': 'debug', 'file': name, 'line': frame.f_lineno, 'func': frame.f_code.co_name,
                   'in_cell': name == _cell_file(frame), 'locals': locs, 'truncated': more,
                   'prompt': str(getattr(dbg, 'prompt', ''))})
        except Exception:
            pass
    def _ended(dbg):
        try:
            if _active and _active[0] is dbg:
                _active[:] = []
                _send({'op': 'debug_end'})
        except Exception:
            pass
    _pre = _base.preloop
    _post = _base.postcmd
    _stop_here = _base.stop_here
    _user_call = _base.user_call
    _user_return = _base.user_return
    _set_trace = _base.set_trace
    _set_continue = _base.set_continue
    _set_quit = _base.set_quit
    def preloop(self):
        _report(self)
        return _pre(self)
    def postcmd(self, stop, line):
        stop = _post(self, stop, line)
        # Python 3.13 queues its own _pdbcmd_print_frame_status at every stop, right
        # after preloop has reported it. Only a command the user sent reports again.
        if not stop and not str(line).startswith('_pdbcmd'):
            _report(self)
        return stop
    def stop_here(self, frame):
        try:
            name = frame.f_code.co_filename
            if name == _own or (frame is not getattr(self, '_cellar_origin', None) and _is_lib(name)):
                return False
        except Exception:
            pass
        return _stop_here(self, frame)
    def user_call(self, frame, argument_list):
        if _is_cell_top(frame):
            return
        return _user_call(self, frame, argument_list)
    def user_return(self, frame, return_value):
        if _is_cell_top(frame):
            return
        return _user_return(self, frame, return_value)
    def set_trace(self, frame=None, *args, **kwargs):
        if frame is None:
            frame = _sys._getframe(1)
        self._cellar_origin = frame
        # IPython prints a line for every hidden frame it steps over. With the
        # machinery skipped above, those lines are only noise in the transcript.
        if hasattr(self, 'report_skipped'):
            self.report_skipped = False
        return _set_trace(self, frame, *args, **kwargs)
    def set_continue(self):
        _ended(self)
        return _set_continue(self)
    def set_quit(self):
        _ended(self)
        return _set_quit(self)
    def _end_of_cell(*_args):
        dbg = _active[0] if _active else None
        _active[:] = []
        if dbg is None:
            return
        try:
            dbg._cellar_origin = None
            dbg.set_continue()
        except Exception:
            pass
    _base.preloop = preloop
    _base.postcmd = postcmd
    _base.stop_here = stop_here
    _base.user_call = user_call
    _base.user_return = user_return
    _base.set_trace = set_trace
    _base.set_continue = set_continue
    _base.set_quit = set_quit
    _base._cellar_debug_hook = True
    # ipykernel points breakpoint() at debugpy, which stops only when a visual
    # debugger client is attached. Cellar has none, so breakpoint() did nothing.
    # Give it back to pdb, the way plain Python has it. A hook the user set stays.
    try:
        if 'debugpy' in (getattr(_sys.breakpointhook, '__name__', '') + getattr(_sys.breakpointhook, '__module__', '')):
            _sys.breakpointhook = _sys.__breakpointhook__
    except Exception:
        pass
    if _ip is not None:
        try:
            _ip.events.register('post_run_cell', _end_of_cell)
        except Exception:
            pass
try:
    _cellar_install_debug_hook()
except Exception:
    pass
del _cellar_install_debug_hook
`.trim();
