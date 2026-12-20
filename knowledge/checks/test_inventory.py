"""Reviewed obligations. Run this file explicitly even if contracts disappear."""
import argparse
import ast
import hashlib
import json
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[2]
KNOWLEDGE = ROOT / "knowledge"
# This list is a review decision. Never discover it from the candidate's index.
OBLIGATIONS = {
    "catalogo": ("catalog", ["knowledge/architecture/catalogo.md"]),
    "nativo": ("native", ["knowledge/architecture/navegador.md", "knowledge/architecture/automatizacion.md", "knowledge/architecture/artefactos.md"]),
    "eventos": ("routes", ["knowledge/architecture/whatsapp.md"]),
    "entrega": ("delivery", ["knowledge/architecture/dot.md", "knowledge/architecture/archivos.md", "knowledge/architecture/hostinger.md"]),
    "servicios": ("services", ["knowledge/data_models/servicios.md"]),
    "trazabilidad": ("sources", ["knowledge/index.md"]),
    "seguimiento": ("tracking", ["knowledge/architecture/seguimiento.md"]),
    "variantes": ("variants", ["knowledge/architecture/variantes.md"]),
    "persistencia": ("persistence", ["knowledge/architecture/persistencia.md"]),
    "identidad": ("identity", ["knowledge/architecture/identidad.md"]),
    "operaciones": ("operations", ["knowledge/architecture/operaciones.md"]),
    "transferencias": ("transfers", ["knowledge/architecture/transferencias.md"]),
    "verificacion": ("inventory", ["knowledge/validacion.md"]),
}
# Only change after comparing the normative text with source evidence.
INVARIANTS = {
    "catalogo": "8bd68f35f238d3c542913a82951e3bc9be7beb38cda57e8e25c8bd6c21159b7a",
    "entrega": "306e97d52e6f1153d11febe71544656d75c518042b2604a3ddbabb82668f63cf",
    "eventos": "e1b2de092c6205f653be73e0125f20bfb8d5a3db73fac69082786209db0735a6",
    "identidad": "985f97f957e9de6383d5b89fda591986c1261db4d09adc2b7bb6362887fb4c14",
    "nativo": "9e450d15adf6c2c6d86d90f0e995a93b0605b43703d48ac9ad3cb5b4ab856596",
    "operaciones": "ded3f3617108c1ab4e8aa58609aa1a2a426642807de4e002915db71dc1bb8774",
    "persistencia": "732a13684d5e3e2b5f76dda636abd6c07cec285ce9f6f780f7f7070864b9f5f5",
    "seguimiento": "cc3c500195644985f226d6ea55325e09629a4319b42d0b8ed5c262a259e50f12",
    "servicios": "9cd740e38d6143042db8c2d32eca5380752872076e4413247ec17595ace40e39",
    "transferencias": "9a34951efe7f2413e8e40e900755c71f32e0818e04d97e673f8cc7044c3e06ff",
    "trazabilidad": "f4133b4a0921965b1921b0a0d6d4e7381fb072a264e6998dd47ddccd06c97315",
    "variantes": "7170da12a89953a2b41ad2726312675df800ed9bd417f0d537f70af86d97a472",
    "verificacion": "eef5db8929e082716beb73c6e9b1e11e920d734eee4da0be3d3f99ac6eb4fd7e",
}
REQUIRED_CASES = {
    "tracking": [
        "Tracking.test_grouped_turn_and_effects_are_per_event",
        "Tracking.test_wrong_profile_recipient_generation_and_event_do_not_join",
        "Tracking.test_registration_local_ack_stops_and_proved_omissions",
        "Tracking.test_scope_and_bridge_read_are_independent",
        "Tracking.test_unavailable_attachment_and_client_turn_do_not_prove_other_stages",
        "Tracking.test_retries_duplicates_and_a_new_message_with_the_same_file",
        "Tracking.test_shared_channel_and_capture_route_do_not_cross",
        "Tracking.test_revision_window_and_permission_at_attempt_are_independent",
        "Tracking.test_incomplete_or_incompatible_evidence_never_supplies_a_missing_key",
        "Tracking.test_original_event_identifiers",
        "Tracking.test_original_attachment_keeps_one_job_per_selection_and_model",
        "Tracking.test_original_renewal_generation_and_secret_rotation",
        "Tracking.test_original_attempt_budget_and_revocation_survive_reopen",
        "Tracking.test_original_generation_change_suspends_old_queue_across_reopen",
    ],
    "variants": [
        "Variants.test_revision_sources_and_hostinger_package",
        "Variants.test_method_inventory_and_negotiation",
        "Variants.test_private_notification_and_json_rpc_errors",
        "Variants.test_roles_and_dispatch_authorization",
        "Variants.test_resource_subscriptions_and_delivery",
        "Variants.test_session_close_and_revocation",
        "Variants.test_human_http_and_native_input",
        "Variants.test_tool_surface_and_changed_results",
        "Variants.test_original_regressions_and_documented_evidence",
    ],
    "persistence": [
        "Persistence.test_indexeddb_reopen_rollback_and_key_cleanup",
        "Persistence.test_cookie_migrations_partition_expiry_and_reopen",
        "Persistence.test_memory_sql_and_documented_evidence",
    ],
    "identity": [
        "Identity.test_reference_and_installed_identity_wiring",
        "Identity.test_registration_enrollment_expiry_and_relink",
        "Identity.test_authenticator_counter_and_cooldown_boundaries",
        "Identity.test_oauth_rotation_revocation_and_resource_lifetime",
        "Identity.test_human_session_cookie_expiry_logout_and_authority",
        "Identity.test_session_events_notify_logout_and_deadline",
        "Identity.test_operation_credential_dispatch_and_original_result",
        "Identity.test_operation_recipient_and_single_dispatch",
        "Identity.test_decision_matches_live_document_actor_and_deadline",
    ],
    "operations": [
        "Operations.test_every_schema_and_required_parameter",
        "Operations.test_permissions_effects_and_limits",
        "Operations.test_nested_declarations_and_documented_exceptions",
        "Operations.test_schemas_with_multiple_visibility_modes",
        "Operations.test_dispatch_fallbacks_and_completion",
        "Operations.test_quarantine_blocks_reads",
        "Operations.test_deferred_waits_and_preview_limits",
        "Operations.test_application_limits_and_fallback_values",
        "Operations.test_tab_capacity_and_buffer_scope",
        "Operations.test_object_input_compatibility_and_flow_selection",
        "Operations.test_secret_mark_precedes_field_or_form_error",
        "Operations.test_last_snapshot_is_per_tab_not_per_selector",
        "Operations.test_input_routes_and_egress",
        "Operations.test_eval_completion_and_timeout",
    ],
    "transfers": [
        "Transfers.test_schema_migrations_reopen_and_delete",
        "Transfers.test_source_invariants",
        "Transfers.test_evidence_links_and_coverage",
    ],
    "catalog": [
        "Catalog.test_reviewed_descriptions",
        "Catalog.test_visibility_and_dispatch",
        "Catalog.test_candidate_and_working_tree",
        "Catalog.test_documented_count_and_sections",
        "Catalog.test_protocol_symbols_and_links",
    ],
    "delivery": [
        "Delivery.test_delivery_retry_clocks",
        "Delivery.test_attachment_offer_parts_and_enqueue",
        "Delivery.test_resource_exact_keys",
        "Delivery.test_manifest_rejects_modified_content",
        "Delivery.test_sse_limits",
        "Delivery.test_webhook_input_boundaries",
        "Delivery.test_services_and_transports",
        "Delivery.test_host_startup_boundaries_and_account_scope",
        "Delivery.test_verified_registration_with_source_unavailable",
        "Delivery.test_renewal_requires_single_matching_destination",
        "Delivery.test_terminal_internal_ack_and_individual_receipt",
        "Delivery.test_closed_id_and_oversized_envelope",
        "Delivery.test_private_bridge_and_classification",
        "Delivery.test_incomplete_audio_failed_transcription_and_remote_verification",
        "Delivery.test_publication_and_read_authorization",
        "Delivery.test_recent_candidates_and_historical_receipts",
    ],
    "inventory": [
        "Inventory.test_contracts_and_nodes",
        "Inventory.test_approved_scope_and_oracles",
        "Inventory.test_verification_path",
        "Inventory.test_project_revisions",
        "Inventory.test_reviewed_invariants",
    ],
    "native": [
        "NativeArchitecture.test_initialize_negotiates_version_and_reuses_the_server_session_id",
        "NativeArchitecture.test_http_request_buffer_parser_and_rpc_statuses",
        "NativeArchitecture.test_catalog_reconciles_readme_inventory_with_native_schemas_and_methods",
        "NativeArchitecture.test_artifact_http_publication_caps_body_and_lineage_independently",
        "NativeArchitecture.test_sse_requires_accept_and_enforces_transport_connection_limits",
        "NativeArchitecture.test_resource_subscription_size_capacity_and_duplicate_at_limit",
        "NativeArchitecture.test_login_reports_submission_navigation_and_quarantine",
        "NativeArchitecture.test_session_delete_cleans_shared_state_and_unsubscribe_removes_one_uri",
        "NativeArchitecture.test_artifact_clear_scope_capacity_and_transport_limits",
        "NativeArchitecture.test_migration_reopens_url_intersects_permissions_and_closes_source_by_default",
        "NativeArchitecture.test_guest_prerequisites_and_mcp_error_layers",
        "NativeArchitecture.test_webmcp_revalidates_document_and_approval_test_scope",
        "NativeArchitecture.test_pinned_webmcp_approval_javascript",
        "NativeArchitecture.test_flow_start_terminal_result_and_retention",
        "NativeArchitecture.test_extensions_install_disabled_require_enable_approval_and_manage_owned_flows",
        "NativeArchitecture.test_network_rules_expire_on_main_load_and_enforce_limits",
        "NativeArchitecture.test_app_mode_storage_defaults_and_distinct_errors",
        "NativeArchitecture.test_local_actions_uses_guest_for_manifest_and_host_for_github_statuses",
    ],
    "routes": [
        "Routes.test_observer_capacity_and_snapshots",
        "Routes.test_unix_peer_and_post_boundary",
        "Routes.test_bridge_payload_boundaries",
        "Routes.test_selected_identity_and_cutoffs",
        "Routes.test_selected_filters_and_text_limits",
        "Routes.test_bridge_direction_fields_and_effective_scope",
        "Routes.test_attachment_selection_and_ack",
        "Routes.test_attachment_job_admission",
        "Routes.test_bridge_order_and_permission_boundary",
        "Routes.test_inbox_models",
        "Routes.test_recipient_and_receipts",
        "Routes.test_documented_decisions",
    ],
    "services": [
        "Services.test_manifest_and_documented_variants",
    ],
    "sources": [
        "Evidence.test_reviewed_native_candidate",
        "Evidence.test_index_and_local_targets",
        "Evidence.test_pinned_objects_and_ranges",
        "Evidence.test_noncanonical_links_are_reported",
    ],
}


def case_ids(module, path):
    tree = ast.parse(path.read_text(encoding="utf8"))
    for cls in tree.body:
        if isinstance(cls, ast.ClassDef):
            for method in cls.body:
                if isinstance(method, ast.FunctionDef) and method.name.startswith("test"):
                    yield f"{module}.{cls.name}.{method.name}"


def required(module):
    return {f"knowledge.checks.test_{module}.{name}" for name in REQUIRED_CASES[module]}


def inspect_receipt(path):
    data = json.loads(path.read_text(encoding="utf8"))
    if data["schema_version"] != 1 or len(data["contracts"]) != len(OBLIGATIONS):
        raise ValueError("Unexpected receipt format or count")
    found = set()
    for record in data["contracts"]:
        name = Path(record["path"]).stem
        if name in found or record["path"] != f"knowledge/contracts/{name}.md":
            raise ValueError(record["path"])
        found.add(name)
        expected = required(OBLIGATIONS[name][0])
        observed = []
        for item in record["ids"]:
            label, fingerprint = item.split(":")
            if not re.fullmatch("[0-9a-f]{64}", fingerprint):
                raise ValueError("Invalid method fingerprint")
            observed.append(bytes.fromhex(label).decode("utf8"))
        if set(observed) != expected or len(observed) != len(expected):
            raise ValueError(f"{name} missing, duplicate or unexpected cases: {set(observed) ^ expected}")
        print(f"{name}: {len(expected)} verified cases")


def check_revisions(mode):
    """Check project commits before discovery. The composite action fetches and verifies its KDD checkout."""
    from knowledge.checks.test_sources import REPOS, batch

    checked = set()
    for name, (directory, pins) in REPOS.items():
        if mode == "projects" and name == "KDD":
            continue
        if not directory.is_dir():
            raise ValueError(f"Missing Git directory for {name}. Expected {', '.join(sorted(pins))}")
        for spec, kind, _ in batch(name, sorted(pins)):
            if kind != "commit":
                raise ValueError(f"{name} expected commit {spec}, got {kind}")
            checked.add((name, spec))
    return checked


class Inventory(unittest.TestCase):
    def test_contracts_and_nodes(self):
        contracts = {f"contracts/{key}.md" for key in OBLIGATIONS}
        nodes = [path for _, paths in OBLIGATIONS.values() for path in paths]
        self.assertEqual(len(nodes), len(set(nodes)))
        expected = contracts | {s.removeprefix("knowledge/") for s in nodes}
        self.assertEqual({p.relative_to(KNOWLEDGE).as_posix() for p in KNOWLEDGE.rglob("*.md")}, expected)
        self.assertEqual({p.name for p in (KNOWLEDGE / "checks").rglob("test*.py")},
                         {f"test_{m}.py" for m, _ in OBLIGATIONS.values()})
        self.assertCountEqual((m for m, _ in OBLIGATIONS.values()), REQUIRED_CASES.keys())

    def test_approved_scope_and_oracles(self):
        for contract, (module, paths) in OBLIGATIONS.items():
            with self.subTest(task=contract):
                doc = (KNOWLEDGE / "contracts" / f"{contract}.md").read_text(encoding="utf8")
                front, body = doc.split("\n---\n", 1)
                oracle = f"knowledge/checks/test_{module}.py"
                command = f"python -m unittest {oracle}"
                digest = hashlib.sha256((ROOT / oracle).read_text(encoding="utf8").encode("utf8")).hexdigest()
                deps = ["Git", "Python 3.11", "stdlib"]
                if module in {"native", "routes", "identity", "tracking"}:
                    deps.append("Node 24")
                fields = {
                    "task": f"ladybird_{module}",
                    "target": paths[0],
                    "test_runner": "python-unittest",
                    "test_command": repr(command),
                    "tests": oracle,
                    "tests_sha256": repr(digest),
                    "oracle_files": repr([oracle]),
                    "touch_only": repr(paths),
                    "deps_allowed": repr(deps),
                    "forbids": "['runtime-changes', 'credentials', 'network-in-tests']",
                }
                for key, value in fields.items():
                    self.assertEqual(re.findall(rf"(?m)^{key}: (.*)$", front), [value], (contract, key))
                self.assertIn(f"\n`{command}`\n", body)
                self.assertCountEqual(case_ids(f"knowledge.checks.test_{module}", ROOT / oracle), required(module))

    def test_reviewed_invariants(self):
        self.assertEqual(set(INVARIANTS), set(OBLIGATIONS))
        for name, expected in INVARIANTS.items():
            with self.subTest(contract=name):
                doc = (KNOWLEDGE / "contracts" / f"{name}.md").read_text(encoding="utf8")
                sections = re.findall(r"(?ms)^## Invariants\n(.*?)(?=^## |\Z)", doc)
                self.assertEqual(len(sections), 1, name)
                digest = hashlib.sha256(sections[0].strip().encode("utf8")).hexdigest()
                self.assertEqual(digest, expected, f"Review normative changes to {name} against its source")

    def test_project_revisions(self):
        from knowledge.checks.test_sources import NATIVE, PRIVATE, VARIANTS, SERVICES, COMPOSE, PIONEROS, KDD

        projects = check_revisions("projects")
        expected = {("ladybird-agentic", ref) for ref in (NATIVE, PRIVATE, VARIANTS, SERVICES, COMPOSE)}
        self.assertEqual(projects, expected | {("pioneros-ia", PIONEROS)})
        workflow = (ROOT / ".github/workflows/kdd-knowledge.yml").read_text(encoding="utf8")
        commands = (KNOWLEDGE / "validacion.md").read_text(encoding="utf8")
        setup = workflow.split("Check obligations before discovering contracts", 1)[0]
        for _, pin in projects:
            self.assertIn(pin, setup)
            self.assertIn(pin, commands)
        self.assertIn("uses: MauricioPerera/KDD/.github/actions/validate-contracts@" + KDD, workflow)
        self.assertIn("kdd-ref: " + KDD, workflow)
        self.assertIn("git -C ../KDD-validator checkout --detach " + KDD, commands)

    def test_verification_path(self):
        procedure = (KNOWLEDGE / "validacion.md").read_text(encoding="utf8")
        command = "python -B -m unittest knowledge/checks/test_inventory.py"
        for item in (command, "validate_contracts.py", "validate_okf.py", "--oracle-receipt",
                     "--receipt", "git show origin/main:knowledge/index.md", "--compare"):
            self.assertIn(item, procedure)
        workflow = (ROOT / ".github/workflows/kdd-knowledge.yml").read_text(encoding="utf8")
        setup = "uses: actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0"
        self.assertEqual(workflow.count(setup), 1)
        inventory = workflow.index(command.replace("python ", "python3 "))
        previous = workflow[workflow.index(setup):inventory]
        self.assertIn("python3 -B -m knowledge.checks.test_inventory --preflight projects", previous)
        self.assertLess(procedure.index("python -B -m knowledge.checks.test_inventory --preflight all"), procedure.index(command))
        self.assertRegex(previous, r"(?m)^          python-version: '3\.11'$")
        self.assertIn("assert sys.version_info[:2] == (3, 11)", previous)
        self.assertLess(workflow.index(command.replace("python ", "python3 ")),
                        workflow.index("uses: MauricioPerera/KDD/"))
        self.assertIn("run-test-commands: 'true'", workflow)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Verify pinned commits or effective KDD case IDs.")
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--receipt", type=Path)
    action.add_argument("--preflight", choices=("projects", "all"))
    args = parser.parse_args()
    if args.preflight:
        for name, ref in sorted(check_revisions(args.preflight)):
            print(name, ref)
    else:
        inspect_receipt(args.receipt)
