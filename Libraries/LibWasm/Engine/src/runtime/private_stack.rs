/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

//! The Windows stack primitive for suspendible interpreter entries. The host
//! stack remains available for embedder callbacks while an interpreter stack is
//! parked.

use std::cell::{Cell, UnsafeCell};
use std::ffi::c_void;
use std::io;
use std::marker::PhantomData;
use std::ptr::NonNull;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};

use super::{FunctionAddress, STACK_RESERVE, Store, Trap, Value, helpers::ImportCall, interpreter};
use crate::abi::{EntryRecord, ExecutionContext, STACK_LIMIT_INTERRUPTED, TRAP_NONE};

const FIBER_FLAG_FLOAT_SWITCH: u32 = 1;
const STACK_RESERVE_BYTES: usize = 8 * 1024 * 1024;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn ConvertThreadToFiberEx(parameter: *mut c_void, flags: u32) -> *mut c_void;
    fn ConvertFiberToThread() -> i32;
    fn CreateFiberEx(
        commit_size: usize,
        reserve_size: usize,
        flags: u32,
        entry: unsafe extern "system" fn(*mut c_void),
        parameter: *mut c_void,
    ) -> *mut c_void;
    fn DeleteFiber(fiber: *mut c_void);
    fn SwitchToFiber(fiber: *mut c_void);
}

thread_local! {
    static ACTIVE_STACK: Cell<Option<NonNull<Control>>> = const { Cell::new(None) };
}

struct HostStack(NonNull<c_void>);

impl HostStack {
    fn attach() -> io::Result<Self> {
        assert!(
            ACTIVE_STACK.get().is_none(),
            "an interpreter stack must be entered from the host"
        );
        let handle = NonNull::new(unsafe { ConvertThreadToFiberEx(std::ptr::null_mut(), FIBER_FLAG_FLOAT_SWITCH) })
            .ok_or_else(io::Error::last_os_error)?;
        Ok(Self(handle))
    }
}

impl Drop for HostStack {
    fn drop(&mut self) {
        // The transition is valid because resume() returned to this fiber.
        let converted = unsafe { ConvertFiberToThread() };
        assert_ne!(converted, 0, "could not restore the interpreter host thread");
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum StackState {
    New,
    Running,
    Parked,
    Returned,
}

struct Control {
    enter: unsafe fn(StackEntry, *mut c_void),
    data: *mut c_void,
    host: Cell<Option<NonNull<c_void>>>,
    state: Cell<StackState>,
    call: Cell<Option<HostCall>>,
    call_result: Cell<u64>,
    stack_top: Cell<usize>,
    parked_stack_start: Cell<usize>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum HostCallKind {
    Runtime,
    Import,
}

#[derive(Clone, Copy)]
struct HostCall {
    context: *mut ExecutionContext,
    invoke: unsafe fn(*mut ExecutionContext) -> u64,
    kind: HostCallKind,
}

/// Park before calling into the embedder on a private interpreter stack.
///
/// # Safety
///
/// The context and its stack operands must remain live until the requesting
/// interpreter resumes. No borrow of the store may cross this boundary.
pub(super) unsafe fn defer_call(
    context: *mut ExecutionContext,
    invoke: unsafe fn(*mut ExecutionContext) -> u64,
    kind: HostCallKind,
) -> Option<u64> {
    let entry = StackEntry(ACTIVE_STACK.get()?);
    let control = unsafe { entry.0.as_ref() };
    assert!(control.call.replace(Some(HostCall { context, invoke, kind })).is_none());
    unsafe { entry.park() };
    Some(control.call_result.get())
}

#[derive(Clone, Copy)]
pub(super) struct StackEntry(NonNull<Control>);

impl StackEntry {
    /// Yield from the interpreter stack to the host that entered it.
    ///
    /// # Safety
    ///
    /// This must run on the stack represented by this token. The caller must
    /// release any store borrows before yielding. If the stack is later
    /// dropped, any live frames must be safe to discard without unwinding.
    pub(super) unsafe fn park(self) {
        let control = unsafe { self.0.as_ref() };
        debug_assert_eq!(control.state.get(), StackState::Running);
        // The Wasm frames and the helper's spills are above this local.
        // Capture the address on the fiber, before switching back to the OS thread stack.
        let stack_marker = 0usize;
        let stack_start = &raw const stack_marker as usize;
        let (low, top) = super::interpreter::thread_stack_bounds();
        assert_eq!(top, control.stack_top.get());
        assert!((low..top).contains(&stack_start));
        control.parked_stack_start.set(stack_start);
        control.state.set(StackState::Parked);
        let host = control.host.get().expect("a running interpreter has a host");
        ACTIVE_STACK.set(None);
        unsafe { SwitchToFiber(host.as_ptr()) };
        debug_assert_eq!(control.state.get(), StackState::Running);
    }
}

pub(super) struct InterpreterStack {
    handle: NonNull<c_void>,
    control: Box<Control>,
    // Fibers and their store belong to the thread that created them.
    _same_thread: PhantomData<Rc<()>>,
}

impl InterpreterStack {
    /// Create a stack that calls `enter` on first resume.
    ///
    /// # Safety
    ///
    /// The entry's data must outlive the stack. The entry must not unwind
    /// across the Windows callback.
    pub(super) unsafe fn new(enter: unsafe fn(StackEntry, *mut c_void), data: *mut c_void) -> io::Result<Self> {
        let mut control = Box::new(Control {
            enter,
            data,
            host: Cell::new(None),
            state: Cell::new(StackState::New),
            call: Cell::new(None),
            call_result: Cell::new(0),
            stack_top: Cell::new(0),
            parked_stack_start: Cell::new(0),
        });
        let handle = NonNull::new(unsafe {
            CreateFiberEx(
                0,
                STACK_RESERVE_BYTES,
                FIBER_FLAG_FLOAT_SWITCH,
                enter_stack,
                (&raw mut *control).cast(),
            )
        })
        .ok_or_else(io::Error::last_os_error)?;
        Ok(Self {
            handle,
            control,
            _same_thread: PhantomData,
        })
    }

    /// Run until the interpreter parks itself or its entry returns.
    pub(super) fn resume(&self) -> io::Result<StackState> {
        let state = self.control.state.get();
        assert!(matches!(state, StackState::New | StackState::Parked));
        assert!(
            self.control.call.get().is_none(),
            "the pending host call must run before resuming"
        );
        let host = HostStack::attach()?;
        self.control.host.set(Some(host.0));
        self.control.state.set(StackState::Running);
        ACTIVE_STACK.set(Some(NonNull::from(self.control.as_ref())));
        unsafe { SwitchToFiber(self.handle.as_ptr()) };
        Ok(self.control.state.get())
    }

    /// Deliver the result of the interpreter's pending request on the host stack.
    fn complete_host_call(&self, complete: impl FnOnce(HostCall) -> u64) {
        assert_eq!(self.control.state.get(), StackState::Parked);
        assert!(ACTIVE_STACK.get().is_none());
        let call = self.control.call.take().expect("no pending host call");
        self.control.call_result.set(complete(call));
    }

    pub(super) fn parked_stack_words(&self) -> Option<(*const usize, usize)> {
        if self.control.state.get() != StackState::Parked {
            return None;
        }
        let start = self.control.parked_stack_start.get();
        let count = (self.control.stack_top.get() - start) / size_of::<usize>();
        Some((std::ptr::with_exposed_provenance(start), count))
    }

    pub(super) fn pending_import_function(&self) -> Option<FunctionAddress> {
        let call = self.control.call.get()?;
        if call.kind != HostCallKind::Import {
            return None;
        }
        // SAFETY: The helper has not run. Its context still holds the pending import.
        Some(unsafe { ImportCall::read(call.context) }.function)
    }
}

impl Drop for InterpreterStack {
    fn drop(&mut self) {
        debug_assert_ne!(self.control.state.get(), StackState::Running);
        unsafe { DeleteFiber(self.handle.as_ptr()) };
    }
}

unsafe extern "system" fn enter_stack(data: *mut c_void) {
    let control = NonNull::new(data.cast::<Control>()).expect("an interpreter stack has a control block");
    let entry = StackEntry(control);
    let control = unsafe { control.as_ref() };
    let (_, top) = super::interpreter::thread_stack_bounds();
    control.stack_top.set(top);
    unsafe { (control.enter)(entry, control.data) };
    control.state.set(StackState::Returned);
    let host = control.host.get().expect("a returning interpreter has a host");
    ACTIVE_STACK.set(None);
    unsafe { SwitchToFiber(host.as_ptr()) };
    std::process::abort();
}

// The entry, context, and slot vectors stay at stable addresses across every
// host callback. The stack is dropped before the data it can refer to.
pub struct SuspendibleInvocation {
    stack: Rc<InterpreterStack>,
    data: Box<UnsafeCell<InvocationData>>,
    pending_trap: Option<Trap>,
    function: FunctionAddress,
}

/// One event from a WebAssembly invocation that may suspend at marked imports.
pub enum InvocationStep {
    Import {
        function: FunctionAddress,
        arguments: Vec<Value>,
    },
    Returned(Vec<Value>),
}

struct InvocationData {
    context: ExecutionContext,
    record: EntryRecord,
    _arguments: Box<[u64]>,
    results: Box<[u64]>,
}

impl SuspendibleInvocation {
    /// Start an invocation on a private interpreter stack.
    ///
    /// # Safety
    ///
    /// Its store and entry function must remain live until the invocation ends.
    /// Every step must use that same store. Reference arguments must remain
    /// rooted until the first step takes ownership of them.
    pub unsafe fn start(store: &mut Store, function: FunctionAddress, arguments: &[Value]) -> Result<Self, Trap> {
        assert!(store.promise_integration);
        if !super::values_match(arguments, &store.function(function).ty.params) {
            return Err(Trap::Host("the arguments do not match the function's type".to_string()));
        }
        let mut slots = Vec::new();
        for argument in arguments.iter().rev() {
            argument.push_slots(&mut slots);
        }
        unsafe { Self::new(store, function, slots.into_boxed_slice()) }
            .map_err(|error| Trap::Host(format!("could not create a suspendible WebAssembly stack: {error}")))
    }

    /// The function must belong to this store, and the store and its entities
    /// must outlive the invocation. Its code must be kept in the interpreter.
    unsafe fn new(store: &mut Store, function: FunctionAddress, arguments: Box<[u64]>) -> io::Result<Self> {
        let header = &store.function(function).header;
        assert_eq!(arguments.len(), header.param_slots as usize);
        let mut results = vec![0; header.result_slots as usize].into_boxed_slice();
        let data = Box::new(UnsafeCell::new(InvocationData {
            context: ExecutionContext {
                stack_limit: AtomicU64::new(0),
                entry_fp: 0,
                entry_record: std::ptr::null_mut(),
                store: std::ptr::null_mut(),
                arguments: [0; 6],
                rtts: std::ptr::null(),
                exception: 0,
                resume: [0; 3],
                interrupt_word: std::ptr::null(),
            },
            record: EntryRecord {
                function: header,
                arguments: arguments.as_ptr(),
                results: results.as_mut_ptr(),
                context: std::ptr::null_mut(),
                trap: TRAP_NONE,
                padding: 0,
                saved_entry_fp: 0,
                saved_entry_record: std::ptr::null_mut(),
            },
            _arguments: arguments,
            results,
        }));
        let entry = data.get();
        unsafe { (*entry).record.context = &raw mut (*entry).context };
        let stack = Rc::new(unsafe { InterpreterStack::new(interpret, entry.cast()) }?);
        store.track_private_stack(&stack);
        Ok(Self {
            stack,
            data,
            pending_trap: None,
            function,
        })
    }

    // Attach the store only during one synchronous step. An idle invocation
    // holds no borrow and can survive another call on the same agent.
    fn with_store<T>(&self, store: &mut Store, execute: impl FnOnce() -> T) -> T {
        let context = unsafe { &raw mut (*self.data.get()).context };
        unsafe {
            (*context).rtts = store.context.rtts;
            (*context).interrupt_word = store.stack_limit_word();
            (*context).store = (store as *mut Store).cast();
        }
        let result = execute();
        unsafe {
            (*context).store = std::ptr::null_mut();
            (*context).rtts = std::ptr::null();
            (*context).interrupt_word = std::ptr::null();
        }
        result
    }

    fn resume(&self, store: &mut Store) -> io::Result<StackState> {
        if store.context.stack_limit.load(Ordering::Relaxed) == STACK_LIMIT_INTERRUPTED {
            let data = self.data.get();
            unsafe { (*data).record.trap = crate::abi::TRAP_STACK_EXHAUSTED };
            self.stack.control.state.set(StackState::Returned);
            return Ok(StackState::Returned);
        }
        self.with_store(store, || self.stack.resume())
    }

    fn with_host_call(&mut self, store: &mut Store, complete: impl FnOnce(HostCall) -> u64) {
        let previous_trap = store.pending_trap.take();
        self.with_store(store, || self.stack.complete_host_call(complete));
        self.pending_trap = store.pending_trap.take();
        store.pending_trap = previous_trap;
    }

    fn service_host_call(&mut self, store: &mut Store) {
        self.with_host_call(store, |call| unsafe { (call.invoke)(call.context) });
    }

    /// Copy the pending import's typed arguments while the execution is parked. The
    /// interpreter retains the original slots and stays parked until completion.
    fn pending_import(
        &self,
        include: impl FnOnce(&super::HostCallback) -> bool,
    ) -> Option<(FunctionAddress, Vec<Value>)> {
        let call = self.stack.control.call.get()?;
        if call.kind != HostCallKind::Import {
            return None;
        }
        // SAFETY: The helper has not run and its fiber and host function are still live.
        let import = unsafe { ImportCall::read(call.context) };
        let function = unsafe { import.function.get() };
        let super::FunctionKind::Host(callback) = &function.kind else {
            unreachable!("only a host function reaches the import helper");
        };
        if !include(callback) {
            return None;
        }
        let mut arguments = vec![Value::I32(0); function.ty.params.len()];
        unsafe { super::read_host_arguments(function, import.arguments, &mut arguments) };
        Some((import.function, arguments))
    }

    /// Supply the result of a host import reported by `advance`.
    pub fn complete_import(&mut self, store: &mut Store, result: Result<Vec<Value>, Trap>) {
        self.with_host_call(store, |call| {
            assert!(call.kind == HostCallKind::Import);
            // SAFETY: with_host_call attached the store. The interpreter has yet to
            // resume and both sets of operand slots are still valid.
            unsafe {
                let import = ImportCall::read(call.context);
                let store = &mut *(*call.context).store.cast::<Store>();
                let result = result.and_then(|values| {
                    super::check_host_results(&values, &store.function(import.function).ty.results)?;
                    super::write_host_results(&values, import.results);
                    Ok(())
                });
                import.finish(call.context, store, result)
            }
        });
    }

    /// Advance until an import yields, the function returns, or an uncaught trap occurs.
    pub fn advance(&mut self, store: &mut Store) -> Result<InvocationStep, Trap> {
        loop {
            let state = self
                .resume(store)
                .map_err(|error| Trap::Host(format!("could not enter a suspendible WebAssembly stack: {error}")))?;
            if state == StackState::Returned {
                let function = self.function;
                let slots = self.results()?;
                let mut slot = slots.len();
                let ty = &store.function(function).ty;
                let values = ty
                    .results
                    .iter()
                    .map(|&ty| {
                        slot -= ty.slot_count() as usize;
                        Value::from_slots(ty, &slots[slot..])
                    })
                    .collect();
                return Ok(InvocationStep::Returned(values));
            }
            if let Some((function, arguments)) = self.pending_import(|callback| callback.may_suspend()) {
                return Ok(InvocationStep::Import { function, arguments });
            }
            self.service_host_call(store);
        }
    }

    fn results(&mut self) -> Result<&[u64], Trap> {
        let data = unsafe { &*self.data.get() };
        if data.record.trap != TRAP_NONE {
            return Err(Trap::from_code(data.record.trap, self.pending_trap.take()));
        }
        assert_eq!(self.stack.control.state.get(), StackState::Returned);
        Ok(&data.results)
    }
}

unsafe fn interpret(_: StackEntry, data: *mut c_void) {
    let invocation = data.cast::<InvocationData>();
    unsafe {
        *(*invocation).context.stack_limit.get_mut() =
            (interpreter::thread_stack_lowest_address().unwrap() + STACK_RESERVE) as u64;
        interpreter::enter(&raw mut (*invocation).record);
    }
}

#[test]
fn parked_entries_keep_distinct_stacks() {
    struct Invocation {
        value: Cell<u32>,
        result: Cell<u32>,
        live_word: Cell<usize>,
    }
    unsafe fn arithmetic(entry: StackEntry, raw: *mut c_void) {
        let invocation = unsafe { &*raw.cast::<Invocation>() };
        let original = invocation.value.get();
        let word = 42usize;
        invocation.live_word.set(&raw const word as usize);
        unsafe { entry.park() };
        let subtotal = original + invocation.value.get();
        unsafe { entry.park() };
        invocation.result.set(subtotal + invocation.value.get());
    }

    let first = Invocation {
        value: Cell::new(20),
        result: Cell::new(0),
        live_word: Cell::new(0),
    };
    let second = Invocation {
        value: Cell::new(30),
        result: Cell::new(0),
        live_word: Cell::new(0),
    };
    let first_stack = unsafe { InterpreterStack::new(arithmetic, (&raw const first).cast_mut().cast()) }.unwrap();
    let second_stack = unsafe { InterpreterStack::new(arithmetic, (&raw const second).cast_mut().cast()) }.unwrap();
    assert_eq!(first_stack.resume().unwrap(), StackState::Parked);
    assert_eq!(second_stack.resume().unwrap(), StackState::Parked);
    for (stack, invocation) in [(&first_stack, &first), (&second_stack, &second)] {
        let (start, words) = stack.parked_stack_words().unwrap();
        assert!((start.addr()..start.addr() + words * size_of::<usize>()).contains(&invocation.live_word.get()));
    }
    first.value.set(11);
    second.value.set(16);
    assert_eq!(second_stack.resume().unwrap(), StackState::Parked);
    assert_eq!(first_stack.resume().unwrap(), StackState::Parked);
    first.value.set(11);
    second.value.set(16);
    assert_eq!(first_stack.resume().unwrap(), StackState::Returned);
    assert_eq!(second_stack.resume().unwrap(), StackState::Returned);
    assert!(first_stack.parked_stack_words().is_none());
    assert!(second_stack.parked_stack_words().is_none());
    assert_eq!(first.result.get(), 42);
    assert_eq!(second.result.get(), 62);
}

#[test]
fn interpreter_entries_park_at_host_imports() {
    use super::{ExternValue, Value};
    use crate::types::{FuncType, ValType};
    use std::sync::Arc;

    // (memory 0 4)
    // (func (export "run") (param i32) (result i32)
    //   i32.const 1 memory.grow drop
    //   local.get 0 local.get 0 call $host i32.add call $host)
    let wasm = [
        0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 96, 1, 127, 1, 127, 2, 13, 1, 3, 101, 110, 118, 5, 112, 97, 117, 115,
        101, 0, 0, 3, 2, 1, 0, 5, 4, 1, 1, 0, 4, 7, 7, 1, 3, 114, 117, 110, 0, 1, 10, 18, 1, 16, 0, 65, 1, 64, 0, 26,
        32, 0, 32, 0, 16, 0, 106, 16, 0, 11,
    ];
    let module = Arc::new(crate::compile(&wasm).unwrap());
    let mut store = Store::new();
    store.disable_jit();
    let memory_grows = Rc::new(Cell::new(0));
    let callback_grows = memory_grows.clone();
    store.memory_grow_callback = Some(Rc::new(move |_| {
        assert!(ACTIVE_STACK.get().is_none());
        callback_grows.set(callback_grows.get() + 1);
    }));
    let observed = Rc::new(std::cell::RefCell::new(Vec::new()));
    let callback_calls = observed.clone();
    let host = store.allocate_host_function(
        FuncType {
            params: vec![ValType::I32],
            results: vec![ValType::I32],
        },
        Rc::new(move |_: &mut Store, arguments: &[Value]| {
            assert!(ACTIVE_STACK.get().is_none());
            let Value::I32(value) = arguments[0] else {
                unreachable!()
            };
            callback_calls.borrow_mut().push(value);
            Ok(vec![Value::I32(value + 1)])
        }),
    );
    let instance = store.instantiate(module, &[ExternValue::Function(host)]).unwrap();
    let Some(ExternValue::Function(function)) = store.instance(instance).export("run") else {
        panic!("missing run export");
    };

    let mut first = unsafe { SuspendibleInvocation::new(&mut store, function, Box::new([20])) }.unwrap();
    let mut second = unsafe { SuspendibleInvocation::new(&mut store, function, Box::new([30])) }.unwrap();
    for (is_first, argument) in [
        (true, None),
        (false, None),
        (true, Some(20)),
        (false, Some(30)),
        (false, Some(61)),
        (true, Some(41)),
    ] {
        let invocation = if is_first { &mut first } else { &mut second };
        assert_eq!(invocation.resume(&mut store).unwrap(), StackState::Parked);
        assert!(unsafe { (*invocation.data.get()).context.store.is_null() });
        if let Some(argument) = argument {
            assert_eq!(
                invocation.pending_import(|_| true),
                Some((host, vec![Value::I32(argument)]))
            );
            if is_first {
                invocation.complete_import(&mut store, Ok(vec![Value::I32(argument + 1)]));
            } else {
                invocation.service_host_call(&mut store);
            }
        } else {
            assert!(invocation.pending_import(|_| true).is_none());
            invocation.service_host_call(&mut store);
        }
    }
    assert_eq!(first.resume(&mut store).unwrap(), StackState::Returned);
    assert_eq!(second.resume(&mut store).unwrap(), StackState::Returned);
    assert_eq!(memory_grows.get(), 2);
    assert_eq!(*observed.borrow(), [30, 61]);
    assert_eq!(first.results(), Ok(&[42][..]));
    assert_eq!(second.results(), Ok(&[62][..]));
    assert!(first.stack.parked_stack_words().is_none());
    assert!(second.stack.parked_stack_words().is_none());

    let mut rejected = unsafe { SuspendibleInvocation::new(&mut store, function, Box::new([9])) }.unwrap();
    assert_eq!(rejected.resume(&mut store).unwrap(), StackState::Parked);
    rejected.service_host_call(&mut store);
    assert_eq!(rejected.resume(&mut store).unwrap(), StackState::Parked);
    assert_eq!(rejected.pending_import(|_| true), Some((host, vec![Value::I32(9)])));
    let tag = store.allocate_tag(FuncType {
        params: vec![ValType::I32],
        results: Vec::new(),
    });
    let reason = store.allocate_exception_with_values(tag, &[Value::I32(123)]);
    rejected.complete_import(&mut store, Err(Trap::UncaughtException(reason)));
    assert_eq!(rejected.resume(&mut store).unwrap(), StackState::Returned);
    assert_eq!(rejected.results(), Err(Trap::UncaughtException(reason)));
    assert_eq!(*observed.borrow(), [30, 61]);

    // Terminating a store while one of its calls is parked cancels the pending
    // host call and stops advertising the parked range to the collector.
    let mut cancelled = unsafe { SuspendibleInvocation::new(&mut store, function, Box::new([7])) }.unwrap();
    assert_eq!(cancelled.resume(&mut store).unwrap(), StackState::Parked);
    assert!(cancelled.stack.parked_stack_words().is_some());
    store
        .context
        .stack_limit
        .store(STACK_LIMIT_INTERRUPTED, Ordering::Relaxed);
    assert_eq!(cancelled.resume(&mut store).unwrap(), StackState::Returned);
    assert_eq!(cancelled.results(), Err(Trap::StackExhausted));
    assert!(cancelled.stack.parked_stack_words().is_none());
    assert_eq!(memory_grows.get(), 3);
}

#[test]
fn an_active_private_interpreter_loop_observes_store_interruption() {
    use std::sync::atomic::AtomicU32;
    use std::time::{Duration, Instant};

    // (memory (export "memory") 1 1 shared)
    // (func (export "spin") i32.const 0 i32.const 1 i32.atomic.store (loop (br 0)))
    let wasm = [
        0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 5, 4, 1, 3, 1, 1, 7, 17, 2, 4, 115, 112, 105, 110,
        0, 0, 6, 109, 101, 109, 111, 114, 121, 2, 0, 10, 17, 1, 15, 0, 65, 0, 65, 1, 254, 23, 2, 0, 3, 64, 12, 0, 11,
        11,
    ];
    let mut store = Store::new();
    store.enable_promise_integration();
    let module = std::sync::Arc::new(crate::compile(&wasm).unwrap());
    let instance = store.instantiate(module, &[]).unwrap();
    let Some(super::ExternValue::Function(function)) = store.instance(instance).export("spin") else {
        panic!("missing spin export");
    };
    let Some(super::ExternValue::Memory(memory)) = store.instance(instance).export("memory") else {
        panic!("missing shared memory");
    };
    let ready = store.memory(memory).data.base as usize;
    let mut invocation = unsafe { SuspendibleInvocation::start(&mut store, function, &[]) }.unwrap();
    let word = store.stack_limit_word() as usize;
    std::thread::scope(|scope| {
        let interrupter = scope.spawn(move || {
            // SAFETY: The store and its shared memory outlive the scoped interrupter.
            let word = unsafe { &*std::ptr::with_exposed_provenance::<AtomicU64>(word) };
            let ready = unsafe { &*std::ptr::with_exposed_provenance::<AtomicU32>(ready) };
            let deadline = Instant::now() + Duration::from_secs(2);
            while ready.load(Ordering::Acquire) == 0 && Instant::now() < deadline {
                std::thread::yield_now();
            }
            let entered = ready.load(Ordering::Acquire) == 1;
            word.store(STACK_LIMIT_INTERRUPTED, Ordering::Relaxed);
            entered
        });
        assert!(matches!(invocation.advance(&mut store), Err(Trap::StackExhausted)));
        assert!(interrupter.join().unwrap());
    });
}
