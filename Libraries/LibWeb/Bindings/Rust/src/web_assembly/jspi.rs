/*
 * Copyright (c) 2026-present, the Ladybird developers.
 *
 * SPDX-License-Identifier: BSD-2-Clause
 */

//! JavaScript Promise Integration for the Windows x86-64 WebAssembly interpreter.

use core::cell::Cell;
use core::ptr::NonNull;
use std::any::Any;
use std::rc::Rc;
use std::sync::OnceLock;

use ak::Utf16FlyString;
use libjs_rust::api::{
    Attribute, DeferGc, EmbedderCell, EmbedderClass, EmbedderValue, ErrorKind, FunctionObject, Gc, GcWeak,
    HostFunction, HostObject, JS_HOST_CLASS_FUNCTION, JS_HOST_CLASS_HAS_CONSTRUCTOR, JS_HOST_CLASS_OBJECT,
    JSCompletion, JSHostClass, JSHostFunctionHooks, JSObject, JSVM, NativeFunction, Object, PrimitiveString, Promise,
    PropertyAttributes, PropertyKey, Realm, Throw, ThrowCompletionOr, Trace, Value, Visitor, Vm, completion_into_abi,
    host_class_of, host_data_of, object_from_abi, vm_from_abi,
};
use libwasm_engine::runtime::{FunctionKind, InvocationStep, SuspendibleInvocation};
use libwasm_engine::types::ValType;

use crate::bindings::promise::{WebIdlPromise, create_promise, reject_promise, resolve_promise};

use super::errors::{WebAssemblyError, error_constructor, throw_webassembly_error};
use super::exported_function::{
    HostFunctionSteps, convert_exported_arguments, convert_host_results, exported_function_address, trap_of_js_throw,
};
use super::values::results_to_js_value;
use super::{Agent, WasmValues, throw_of_trap};

pub(super) fn enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var_os("LADYBIRD_EXPERIMENTAL_JSPI").is_some_and(|value| value == "1"))
}

static SUSPENDING_OBJECT: JSHostClass = JSHostClass::new(
    JS_HOST_CLASS_OBJECT,
    "WebAssembly.Suspending",
    None,
    core::ptr::null(),
    0,
);
static SUSPENDING_HOOKS: JSHostFunctionHooks = JSHostFunctionHooks {
    call: Some(call_suspending),
    construct: Some(construct_suspending),
    finalize: None,
};
static SUSPENDING_CONSTRUCTOR: JSHostClass = JSHostClass::new(
    JS_HOST_CLASS_FUNCTION,
    "WebAssembly.SuspendingConstructor",
    None,
    (&raw const SUSPENDING_HOOKS).cast(),
    JS_HOST_CLASS_HAS_CONSTRUCTOR,
);

pub(super) fn install(vm: &Vm, realm: Gc<Realm>, namespace: Gc<Object>) {
    let attributes = PropertyAttributes::new(Attribute::WRITABLE | Attribute::CONFIGURABLE);
    let configurable = PropertyAttributes::new(Attribute::CONFIGURABLE);
    let prototype = Object::create(vm, realm, Some(realm.intrinsics().object_prototype(vm)));
    // SAFETY: The class has function hooks and no embedder data.
    let constructor = unsafe {
        HostFunction::create_without_own_properties(
            vm,
            realm,
            &SUSPENDING_CONSTRUCTOR,
            Utf16FlyString::from_utf8("Suspending"),
            Some(realm.function_prototype()),
            None,
        )
    }
    .upcast::<Object>();
    constructor.define_direct_property(
        vm,
        &vm.names.prototype,
        Value::from_object(prototype),
        PropertyAttributes::new(0),
    );
    constructor.define_direct_property(
        vm,
        &vm.names.name,
        Value::from_string(PrimitiveString::create_from_utf8(vm, "Suspending")),
        configurable,
    );
    constructor.define_direct_property(vm, &vm.names.length, Value::from_i32(1), configurable);
    prototype.define_direct_property(vm, &vm.names.constructor, Value::from_object(constructor), attributes);
    namespace.define_direct_property(
        vm,
        &PropertyKey::from_utf8("Suspending"),
        Value::from_object(constructor),
        attributes,
    );

    let name = PropertyKey::from_utf8("promising");
    let promising = NativeFunction::create(vm, (), |vm, &()| promising(vm), 1, &name, Some(realm), None, None);
    namespace.define_direct_property(vm, &name, Value::from_object(promising.upcast::<Object>()), attributes);

    let error = WebAssemblyError::Suspend;
    namespace.define_direct_property(
        vm,
        &PropertyKey::from_utf8(error.name()),
        Value::from_object(error_constructor(vm, realm, error)),
        attributes,
    );
}

unsafe extern "C" fn call_suspending(_function: *mut JSObject, vm: *mut JSVM) -> JSCompletion {
    // SAFETY: The VM's host function hook receives this live VM.
    let vm = unsafe { vm_from_abi(vm) };
    completion_into_abi(vm.throw_completion_with_message::<Value>(
        ErrorKind::TypeError,
        "WebAssembly.Suspending must be constructed with new".to_string(),
    ))
}

unsafe extern "C" fn construct_suspending(
    function: *mut JSObject,
    vm: *mut JSVM,
    new_target: *mut JSObject,
) -> JSCompletion {
    // SAFETY: All three arguments come from the VM's host constructor dispatch.
    let (vm, constructor, new_target) =
        unsafe { (vm_from_abi(vm), object_from_abi(function), object_from_abi(new_target)) };
    completion_into_abi(new_suspending(vm, constructor, new_target))
}

fn new_suspending(vm: &Vm, constructor: Gc<Object>, new_target: Gc<Object>) -> ThrowCompletionOr<Value> {
    let argument = vm.argument(0);
    if !argument.is_function() {
        return vm.throw_completion_with_message(
            ErrorKind::TypeError,
            "WebAssembly.Suspending requires a callable".to_string(),
        );
    }
    let callable = argument.as_function();
    let mut prototype = new_target.get(vm, &vm.names.prototype)?;
    if !prototype.is_object() {
        prototype = constructor.get(vm, &vm.names.prototype)?;
    }
    let realm = vm.current_realm().expect("a constructor runs in a realm");
    let wrapper = DeferGc::scope(vm, |_| {
        // SAFETY: The callable is a live cell, and the wrapper traces its host data.
        unsafe {
            HostObject::create(
                vm,
                realm,
                &SUSPENDING_OBJECT,
                Some(prototype.as_object()),
                None,
                NonNull::new(callable.as_ptr().cast()),
            )
        }
    });
    Ok(Value::from_object(wrapper.upcast::<Object>()))
}

pub(super) fn suspending_callable(value: Value) -> Option<Gc<FunctionObject>> {
    let object = value.is_object().then(|| value.as_object())?;
    if !core::ptr::eq(host_class_of(&object)?, &SUSPENDING_OBJECT) {
        return None;
    }
    let data = host_data_of(&object).expect("a Suspending object holds its callable");
    // SAFETY: Only new_suspending creates objects of this class.
    Some(unsafe { Gc::from_non_null(data.cast()) })
}

pub(super) fn as_promise(value: Value) -> Option<Gc<Promise>> {
    value.is_object().then(|| value.as_object())?.downcast::<Promise>()
}

pub(super) fn suspend_error(vm: &Vm) -> Throw {
    let realm = vm.current_realm().expect("a WebAssembly import runs in a realm");
    throw_webassembly_error(
        vm,
        realm,
        WebAssemblyError::Suspend,
        "WebAssembly cannot suspend across a JavaScript frame or without a promising export",
    )
}

fn promising(vm: &Vm) -> ThrowCompletionOr<Value> {
    let argument = vm.argument(0);
    if !argument.is_object() || exported_function_address(argument.as_object()).is_none() {
        return vm.throw_completion_with_message(
            ErrorKind::TypeError,
            "WebAssembly.promising requires a WebAssembly exported function".to_string(),
        );
    }
    let wrapper = NativeFunction::create_anonymous(vm, argument.as_object(), |vm, function| invoke(vm, *function), 0);
    Ok(Value::from_object(wrapper.upcast::<Object>()))
}

struct WaitingImport {
    invocation: SuspendibleInvocation,
    results: Vec<ValType>,
}

pub(super) struct Operation {
    realm: Gc<Realm>,
    export: Gc<Object>,
    promise: WebIdlPromise,
    results: Gc<EmbedderCell<WasmValues>>,
    result_types: Vec<ValType>,
    waiting: Cell<Option<WaitingImport>>,
}

// SAFETY: The waiting import owns native interpreter storage. The store traces its parked stack.
unsafe impl Trace for Operation {
    fn trace(&self, visitor: &mut Visitor) {
        self.realm.trace(visitor);
        self.export.trace(visitor);
        self.promise.trace(visitor);
        self.results.trace(visitor);
    }
}

static OPERATION_CLASS: EmbedderClass<Operation> = EmbedderClass::new("WebAssemblyPromiseInvocation");

impl EmbedderValue for Operation {
    const CLASS: &'static EmbedderClass<Self> = &OPERATION_CLASS;
}

pub(super) type WeakOperation = GcWeak<EmbedderCell<Operation>>;

impl Operation {
    pub(super) fn cancel(&self) {
        drop(self.waiting.take());
    }
}

fn invoke(vm: &Vm, export: Gc<Object>) -> ThrowCompletionOr<Value> {
    let realm = vm.current_realm().expect("a promising export runs in a realm");
    let promise = create_promise(vm, realm);
    let agent = Agent::the(vm);
    let function = exported_function_address(export).expect("the promising wrapper holds an exported function");
    let ty = agent.store().function(function).ty.clone();
    let arguments = match convert_exported_arguments(vm, &ty) {
        Ok(arguments) => arguments,
        Err(throw) => {
            reject_promise(vm, promise, throw.value());
            return Ok(Value::from_object(promise.promise()));
        }
    };
    let results = WasmValues::allocate(vm);
    let operation = OPERATION_CLASS.allocate(vm, |_| Operation {
        realm,
        export,
        promise,
        results,
        result_types: ty.results,
        waiting: Cell::new(None),
    });
    // SAFETY: The operation traces the export, the argument container stays on the host stack, and
    // all advancement and cancellation take place on the same agent before its store is destroyed.
    let invocation = unsafe { SuspendibleInvocation::start(agent.store(), function, &arguments.values()) };
    match invocation {
        Ok(invocation) => advance(vm, operation, invocation),
        Err(trap) => reject_promise(vm, promise, throw_of_trap(vm, trap).value()),
    }
    core::hint::black_box(arguments);
    Ok(Value::from_object(promise.promise()))
}

fn advance(vm: &Vm, operation: Gc<EmbedderCell<Operation>>, invocation: SuspendibleInvocation) {
    advance_inner(vm, operation, invocation);
    // The host stack roots the operation during calls into JavaScript and the interpreter.
    core::hint::black_box(operation);
}

fn advance_inner(vm: &Vm, operation: Gc<EmbedderCell<Operation>>, mut invocation: SuspendibleInvocation) {
    let agent = Agent::current();
    loop {
        match invocation.advance(agent.store()) {
            Ok(InvocationStep::Returned(values)) => {
                operation.results.set(vm, values, &operation.result_types);
                match results_to_js_value(vm, &operation.results.values(), &operation.result_types) {
                    Ok(value) => resolve_promise(vm, operation.promise, value),
                    Err(throw) => reject_promise(vm, operation.promise, throw.value()),
                }
                return;
            }
            Err(trap) => {
                reject_promise(vm, operation.promise, throw_of_trap(vm, trap).value());
                return;
            }
            Ok(InvocationStep::Import { function, arguments }) => {
                let function = agent.store().function(function);
                let results = function.ty.results.clone();
                let FunctionKind::Host(callback) = &function.kind else {
                    unreachable!("the interpreter yielded a host import");
                };
                let callback = Rc::clone(callback);
                let steps = (&*callback as &dyn Any)
                    .downcast_ref::<HostFunctionSteps>()
                    .expect("suspending imports are JavaScript functions");
                let result = steps.call_javascript(vm, &arguments);
                if let Ok(value) = result
                    && let Some(promise) = as_promise(value)
                {
                    operation.waiting.set(Some(WaitingImport { invocation, results }));
                    agent.track_jspi_operation(operation);
                    attach_reactions(vm, operation, promise);
                    return;
                }
                let result = result
                    .and_then(|value| convert_host_results(vm, value, &results))
                    .map_err(|throw| trap_of_js_throw(agent, throw.value()));
                invocation.complete_import(agent.store(), result);
            }
        }
    }
}

fn attach_reactions(vm: &Vm, operation: Gc<EmbedderCell<Operation>>, promise: Gc<Promise>) {
    let name = PropertyKey::from_utf8("");
    let fulfilled = NativeFunction::create(
        vm,
        operation,
        |vm, &operation| {
            resume(vm, operation, Ok(vm.argument(0)));
            Ok(Value::UNDEFINED)
        },
        1,
        &name,
        Some(operation.realm),
        None,
        None,
    );
    let rejected = NativeFunction::create(
        vm,
        operation,
        |vm, &operation| {
            resume(vm, operation, Err(vm.argument(0)));
            Ok(Value::UNDEFINED)
        },
        1,
        &name,
        Some(operation.realm),
        None,
        None,
    );
    promise.perform_then(
        vm,
        Value::from_object(fulfilled.upcast::<Object>()),
        Value::from_object(rejected.upcast::<Object>()),
        None,
    );
}

fn resume(vm: &Vm, operation: Gc<EmbedderCell<Operation>>, result: Result<Value, Value>) {
    let Some(WaitingImport {
        mut invocation,
        results,
    }) = operation.waiting.take()
    else {
        return;
    };
    let agent = Agent::current();
    let result = result
        .and_then(|value| convert_host_results(vm, value, &results).map_err(|throw| throw.value()))
        .map_err(|reason| trap_of_js_throw(agent, reason));
    invocation.complete_import(agent.store(), result);
    advance(vm, operation, invocation);
}
