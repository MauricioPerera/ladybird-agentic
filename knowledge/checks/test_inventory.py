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
    "verificacion": ("inventory", ["knowledge/validacion.md"]),
}
REQUIRED_CASES = {
    "catalog": [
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
                if module in {"native", "routes"}:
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

    def test_verification_path(self):
        procedure = (KNOWLEDGE / "validacion.md").read_text(encoding="utf8")
        command = "python -B -m unittest knowledge/checks/test_inventory.py"
        for item in (command, "validate_contracts.py", "validate_okf.py", "--oracle-receipt",
                     "--receipt", "git show origin/main:knowledge/index.md", "--compare"):
            self.assertIn(item, procedure)
        workflow = (ROOT / ".github/workflows/kdd-knowledge.yml").read_text(encoding="utf8")
        self.assertLess(workflow.index(command.replace("python ", "python3 ")),
                        workflow.index("uses: MauricioPerera/KDD/"))
        self.assertIn("run-test-commands: 'true'", workflow)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Verify the effective KDD case IDs.")
    parser.add_argument("--receipt", required=True, type=Path)
    inspect_receipt(parser.parse_args().receipt)
