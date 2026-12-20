"""Offline checks of fixed sources and their SQL, not a browser execution."""
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
import unittest

REV = '833a4029421ba8dd8a7ff79f9ebfe68d6cacf1dc'
BASE = 'https://github.com/MauricioPerera/ladybird-agentic/blob/' + REV + '/'


def source(path):
    env = os.environ.copy()
    env.update(GIT_NO_LAZY_FETCH='1', GIT_NO_REPLACE_OBJECTS='1')
    return subprocess.check_output(['git', 'show', REV + ':' + path], env=env, timeout=20).decode('utf-8')


def statement(code, name):
    return re.search(r'statements\.' + name + r' = TRY\(database\.prepare_statement\("([^"]+)"sv\)', code).group(1)


def migrations(code):
    return re.findall(r'\.sql = R"#\((.*?)\)#"sv', code, re.S)


class Persistence(unittest.TestCase):
    def test_indexeddb_reopen_rollback_and_key_cleanup(self):
        code = source('Libraries/LibWebView/IndexedDBStore.cpp')
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / 'test.sqlite')
            db = sqlite3.connect(path)
            try:
                db.executescript(migrations(code)[0])
                for key, timestamp in [('a', 10), ('b', 20)]:
                    db.execute(statement(code, 'put_database'), (key, b'db', b'meta'))
                    db.execute(statement(code, 'put_record'), (key, b'db', 1, b'key', key.encode(), b''))
                    db.execute(statement(code, 'set_last_write'), (timestamp, key, b'db'))
                db.commit()
                db.execute(statement(code, 'delete_storage_key_records'), ('b',))
                db.rollback()
            finally:
                db.close()
            db = sqlite3.connect(path)
            try:
                self.assertEqual(db.execute(statement(code, 'select_records'), ('b',)).fetchone()[3], b'b')
                self.assertEqual(db.execute(statement(code, 'select_storage_keys_written_since'), (15,)).fetchall(), [('b',)])
                db.execute(statement(code, 'delete_storage_key_records'), ('a',))
                db.execute(statement(code, 'delete_storage_key_databases'), ('a',))
                db.commit()
                self.assertEqual(db.execute(statement(code, 'select_records'), ('a',)).fetchall(), [])
                self.assertEqual(len(db.execute(statement(code, 'select_records'), ('b',)).fetchall()), 1)
            finally:
                db.close()
            db = sqlite3.connect(path)
            try:
                self.assertEqual(db.execute(statement(code, 'select_databases'), ('a',)).fetchall(), [])
                self.assertEqual(len(db.execute(statement(code, 'select_databases'), ('b',)).fetchall()), 1)
            finally:
                db.close()

    def test_cookie_migrations_partition_expiry_and_reopen(self):
        code = source('Libraries/LibWebView/CookieJar.cpp')
        sql = migrations(code)
        self.assertEqual(len(sql), 3)
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / 'cookies.sqlite')
            db = sqlite3.connect(path)
            try:
                db.executescript(sql[0])
                db.execute("INSERT INTO Cookies (name,value,same_site,creation_time,last_access_time,expiry_time,domain,path,secure,http_only,host_only,persistent) VALUES ('n','old',1,1,1,10,'example','/',0,0,1,1)")
                db.commit()
                for migration in sql[1:]:
                    db.executescript(migration)
                insert = statement(code, 'insert_cookie')
                db.execute(insert, ('n','other',1,1,1,30,'example','/',0,0,1,1,'other'))
                db.execute(insert, ('n','domain',1,1,1,30,'example','/',0,0,0,1,''))
                db.commit()
            finally:
                db.close()
            db = sqlite3.connect(path)
            try:
                self.assertEqual(len(db.execute(statement(code, 'select_all_cookies')).fetchall()), 3)
                db.execute(statement(code, 'expire_cookie'), (20,))
                db.commit()
                self.assertEqual({row[1] for row in db.execute(statement(code, 'select_all_cookies'))}, {'other', 'domain'})
            finally:
                db.close()

    def test_memory_sql_and_documented_evidence(self):
        code = source('Libraries/LibWebView/IndexedDBStore.cpp')
        db = sqlite3.connect(':memory:')
        try:
            db.executescript(migrations(code)[0])
            self.assertEqual(db.execute(statement(code, 'select_databases'), ('missing',)).fetchall(), [])
        finally:
            db.close()
        doc = Path('knowledge/architecture/persistencia.md').read_text(encoding='utf-8')
        sections = re.split(r'(?m)^## ', doc)[1:]
        self.assertEqual(len(sections), 7)
        decisive = ['backend IndexedDB', 'headless', 'contenedor efímero', 'sincronizan periódicamente',
                    'claves escritas', 'demasiado nuevo', 'WhatsApp']
        for section, phrase in zip(sections, decisive):
            self.assertIn(phrase, section)
            self.assertIn(BASE, section)
        refs = re.findall(re.escape(BASE) + r'([^\s)#]+)#L(\d+)-L(\d+)', doc)
        self.assertGreaterEqual(len(refs), 15)
        for path, first, last in refs:
            lines = source(path).splitlines()
            self.assertTrue(1 <= int(first) <= int(last) <= len(lines), (path, first, last))
        for path, names in {
            'Tests/LibWebView/TestIndexedDBStore.cpp': ['rows_outlive_the_store_that_wrote_them', 'clearing_site_data_finds_and_deletes_the_storage_keys_written_since', 'a_durable_write_is_stored_like_any_other'],
            'Tests/LibWebView/TestCookieJar.cpp': ['cookies_round_trip_on_fresh_database', 'unversioned_cookie_table_is_stamped_and_preserved', 'newer_cookie_schema_reports_database_too_new'],
            'Tests/LibWebView/TestProfile.cpp': ['temporary_profiles_are_unique_and_removed', 'profile_databases_are_isolated'],
        }.items():
            native = source(path)
            for name in names:
                self.assertIn('TEST_CASE(' + name + ')', native)
                self.assertIn('`' + name + '`', doc)
        app = source('Libraries/LibWebView/Application.cpp')
        for text in ('is_ephemeral_container_id(container_id)', 'auto persist_indexed_db = the().m_persists_sessions',
                     'indexed_db_outcome == Database::MigrationOutcome::Success && !might_share_profile',
                     'm_persists_sessions = !might_share_profile && !m_browser_options.app_mode.has_value()',
                     'falling back to in-memory storage', 'Database::MigrationMode::CheckOnly'):
            self.assertIn(text, app)


if __name__ == '__main__':
    unittest.main()
