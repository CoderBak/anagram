"""Native registration tests use only temporary homes and an in-memory registry."""
import importlib.util
import json
import os
import shlex
import shutil
import signal
import time
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
SOURCE = Path(__file__).resolve().parents[1] / 'installer/native_registration.py'
spec = importlib.util.spec_from_file_location('native_registration', SOURCE)
reg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reg)
ID = 'abcdefghijklmnopabcdefghijklmnop'


class FakeRegistry:
    def __init__(self): self.values = {}; self.fail = None
    def read(self, browser, view): return self.values.get((browser, view))
    def write(self, browser, view, value):
        if self.fail == (browser, view):
            self.fail = None
            raise OSError('injected registry error')
        if value is None: self.values.pop((browser, view), None)
        else: self.values[(browser, view)] = value


class RegistrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.user = Path(self.temp.name).resolve() / 'user'
        self.home = self.user / 'component with spaces'
        for p in ('app', 'bin', 'run'): (self.home / p).mkdir(parents=True, exist_ok=True)
        (self.home / '.anagram-home').write_text('owned')
        (self.home / 'app/native_host.py').write_text('# fixture')
        (self.home / 'bin/anagram-native.exe').write_bytes(b'fixture')
        self.registry = FakeRegistry()
        if os.name == 'nt':
            # The POSIX layout's directory lock is flock, which Windows lacks; a Windows host only
            # ever registers the Windows layout (lock_hkcu). The layout checks run here all the
            # same, under a plain file's descriptor; the lock's own tests are POSIX-only.
            def stand_in(manifest, created):
                return os.open(Path(self.temp.name) / 'posix-lock', os.O_RDWR | os.O_CREAT, 0o600)
            stub = patch.object(reg, 'lock_registrations', stand_in)
            stub.start()
            self.addCleanup(stub.stop)

    def register(self, browser='chrome', extension=ID, platform='linux', language='en', record=False):
        return reg.register(self.home, browser, extension, language, user_home=self.user,
                            platform=platform, registry=self.registry, record_install=record)

    def unregister(self, platform='linux'):
        return reg.unregister(self.home, user_home=self.user, platform=platform, registry=self.registry)

    def test_exact_chrome_origin_and_private_launcher(self):
        e = self.register()
        d = json.loads(Path(e['manifest']).read_text())
        self.assertEqual(d['allowed_origins'], ['chrome-extension://' + ID + '/'])
        self.assertEqual(d['path'], str(self.home / 'bin/anagram-native'))
        script = Path(d['path']).read_text()
        self.assertIn(' -I -u ', script)
        self.assertNotIn('python3 ', script)
        if os.name != 'nt': self.assertEqual(Path(e['manifest']).stat().st_mode & 0o777, 0o600)
        marker = json.loads((self.home / reg.OWNER).read_text())
        self.assertEqual(marker['home'], str(self.home))

    def test_mac_firefox_and_chrome_paths(self):
        first = self.register(platform='darwin')
        second = self.register('firefox', reg.FIREFOX_ID, 'darwin', 'zh_CN')
        self.assertIn('Library/Application Support/Google/Chrome/', Path(first['manifest']).as_posix())
        self.assertIn('Library/Application Support/Mozilla/', Path(second['manifest']).as_posix())
        self.assertEqual(json.loads(Path(second['manifest']).read_text())['allowed_extensions'], [reg.FIREFOX_ID])
        self.unregister('darwin')
        self.assertFalse(Path(first['manifest']).exists())
        self.assertFalse(Path(second['manifest']).exists())

    def test_invalid_origin_and_language_refused_without_writes(self):
        for browser, extension, language in [('chrome','*','en'),('chrome','a'*31,'en'),('chrome','z'*32,'en'),('firefox','foreign@example.org','en'),('chrome',ID,'xx')]:
            with self.assertRaises(ValueError): self.register(browser,extension,language=language)
        self.assertFalse((self.home / reg.INVENTORY).exists())

    def test_safari_receipt_stays_in_home_without_browser_registration(self):
        entry = self.register('safari', 'dev.coderbak.Anagram.Extension (TEAM123)', 'darwin')
        path = Path(entry['manifest'])
        self.assertEqual(path, self.home / 'native/safari.json')
        self.assertEqual(json.loads(path.read_text())['browser'], 'safari')
        self.assertFalse((self.user / 'Library').exists())
        self.assertFalse((self.home / 'bin/anagram-native').exists())
        self.unregister('darwin')
        self.assertFalse(path.exists())

    def test_safari_refuses_other_platforms_and_foreign_receipt_cleanup(self):
        with self.assertRaisesRegex(ValueError, 'macOS'):
            self.register('safari', 'dev.coderbak.Anagram.Extension', 'linux')
        entry = self.register('safari', 'dev.coderbak.Anagram.Extension', 'darwin')
        path = Path(entry['manifest'])
        path.write_text('another owner')
        with self.assertRaisesRegex(ValueError, 'modified'):
            self.unregister('darwin')
        self.assertEqual(path.read_text(), 'another owner')

    def test_inventory_precedes_publishing_manifest_and_records_commit_last(self):
        target = reg.manifest_path(self.home, self.user, 'chrome', 'linux')
        publish = reg.atomic_write
        phases = []
        def observe(path, data, mode=0o600):
            if path == target:
                journal = reg.inventory(self.home, self.user, 'linux')
                self.assertEqual(journal['pending_transaction'], 'stage-1')
                self.assertTrue(reg.registration_matches(journal['registrations'][0], data))
                phases.append('publish')
            publish(path, data, mode)
        with patch.object(reg, 'atomic_write', side_effect=observe):
            reg.register(self.home, 'chrome', ID, 'en', user_home=self.user, platform='linux', transaction='stage-1')
        self.assertEqual(phases, ['publish'])
        journal = reg.inventory(self.home, self.user, 'linux')
        self.assertEqual(journal['install_transaction'], 'stage-1')
        self.assertNotIn('pending_transaction', journal)

    def test_interrupted_browser_registration_accepts_both_known_manifest_versions(self):
        old = self.register(platform='linux')
        target = Path(old['manifest'])
        original = target.read_bytes()
        new_id = 'p' * 32
        updated = reg.register(self.home, 'chrome', new_id, 'en', platform='linux', user_home=self.user)
        inventory = reg.inventory(self.home, self.user, 'linux')
        inventory['pending_transaction'] = 'stage-2'
        inventory['registrations'][0]['previous_sha256'] = old['sha256']
        for published in (original, target.read_bytes()):
            with self.subTest(published=published == original):
                reg.atomic_write(self.home / reg.INVENTORY, reg.encoded(inventory))
                target.write_bytes(published)
                finished = reg.register(self.home, 'chrome', new_id, 'en', platform='linux',
                                        user_home=self.user, transaction='stage-2')
                self.assertEqual(finished, updated)
                value = reg.inventory(self.home, self.user, 'linux')
                self.assertEqual(value['install_transaction'], 'stage-2')
                self.assertNotIn('previous_sha256', value['registrations'][0])

    def test_posix_late_receipt_survives_partial_runtime_removal(self):
        retired = self.home / reg.UNINSTALLING
        reg.atomic_write(retired, reg.encoded({'schema_version': 1, 'host': reg.HOST, 'home': str(self.home)}))
        files = {'venv/bin/python': 'link:/private/python', 'venv/bin': 'dir', 'venv': 'dir'}
        plan = reg.late_removal_plan(self.home, files)
        sha = json.loads(retired.read_bytes())['recovery_sha256']
        self.assertEqual(reg.file_signature(plan), sha)
        self.assertIn(b'link:/private/python\tvenv/bin/python\n', plan.read_bytes())
        self.assertEqual(reg.late_removal_plan(self.home, {}), plan)
        plan.write_bytes(b'edited')
        with self.assertRaisesRegex(ValueError, 'edited'):
            reg.late_removal_plan(self.home, files)
        self.assertEqual(plan.read_bytes(), b'edited')

    def test_foreign_manifest_not_overwritten(self):
        path = reg.manifest_path(self.home,self.user,'chrome','linux')
        path.parent.mkdir(parents=True); path.write_text('foreign')
        with self.assertRaisesRegex(ValueError,'different'): self.register()
        self.assertEqual(path.read_text(),'foreign')

    @unittest.skipIf(os.name == 'nt', 'POSIX registration lock')
    def test_two_homes_racing_for_one_browser_leave_one_owner(self):
        other = self.user / 'second home'
        for p in ('app', 'bin', 'run'): (other / p).mkdir(parents=True)
        (other / '.anagram-home').write_text('owned'); (other / 'app/native_host.py').write_text('# fixture')
        write, both_checked = reg.atomic_write, threading.Barrier(2, timeout=1)
        def racing(path, value, mode=0o600):
            if path.name == reg.HOST + '.json':
                try: both_checked.wait()  # the first writer waits until the other home has checked as well
                except threading.BrokenBarrierError: pass
            return write(path, value, mode)
        results = {}
        def register(home):
            try: results[home] = reg.register(home, 'chrome', ID, 'en', user_home=self.user, platform='linux')
            except ValueError as exc: results[home] = exc
        with patch.object(reg, 'atomic_write', side_effect=racing):
            threads = [threading.Thread(target=register, args=(home,)) for home in (self.home, other)]
            for thread in threads: thread.start()
            for thread in threads: thread.join(15)
        owners = [home for home, result in results.items() if isinstance(result, dict)]
        self.assertEqual(len(owners), 1, results)
        loser, = {self.home, other} - set(owners)
        self.assertRegex(str(results[loser]), 'different')
        reg.unregister(owners[0], user_home=self.user, platform='linux')
        self.assertFalse(reg.manifest_path(owners[0], self.user, 'chrome', 'linux').exists())

    def test_two_homes_racing_for_one_browser_on_windows_leave_one_hkcu_owner(self):
        other = self.user / 'second home'
        for p in ('app', 'bin', 'run'): (other / p).mkdir(parents=True)
        (other / '.anagram-home').write_text('owned'); (other / 'app/native_host.py').write_text('# fixture')
        (other / 'bin/anagram-native.exe').write_bytes(b'fixture')
        write = self.registry.write
        both_checked = {view: threading.Barrier(2, timeout=1) for view in (32, 64)}
        def racing(browser, view, value):
            if value is not None:
                try: both_checked[view].wait()  # the first writer of each view waits until the other home has read it too
                except threading.BrokenBarrierError: pass
            return write(browser, view, value)
        self.registry.write = racing
        results = {}
        def register(home):
            try: results[home] = reg.register(home, 'chrome', ID, 'en', user_home=self.user, platform='win32', registry=self.registry)
            except ValueError as exc: results[home] = exc
        threads = [threading.Thread(target=register, args=(home,)) for home in (self.home, other)]
        for thread in threads: thread.start()
        for thread in threads: thread.join(15)
        owners = [home for home, result in results.items() if isinstance(result, dict)]
        self.assertEqual(len(owners), 1, results)
        loser, = {self.home, other} - set(owners)
        self.assertRegex(str(results[loser]), 'different native host')
        self.assertEqual(set(self.registry.values.values()), {str(reg.manifest_path(owners[0], self.user, 'chrome', 'win32'))})
        reg.unregister(owners[0], user_home=self.user, platform='win32', registry=self.registry)
        self.assertEqual(self.registry.values, {})

    @unittest.skipIf(os.name == 'nt', 'unprivileged Windows symlinks vary by policy')
    def test_registration_parent_symlink_refused(self):
        outside = self.user / 'outside'; outside.mkdir()
        (self.user / '.config').symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(ValueError,'link'): self.register()
        self.assertEqual(list(outside.iterdir()),[])

    @unittest.skipIf(os.name == 'nt', 'POSIX permissions')
    def test_a_home_others_could_write_to_is_refused(self):
        for path in (self.home, self.home / 'app'):
            os.chmod(path, 0o770)
            with self.assertRaisesRegex(ValueError, 'writable by you alone'): self.register()
            os.chmod(path, 0o700)
        os.chmod(self.user, 0o777)  # a parent others could rename the home out of, no sticky bit
        try:
            with self.assertRaisesRegex(ValueError, 'could let another user replace'): self.register()
        finally:
            os.chmod(self.user, 0o700)
        self.register()

    def test_modified_registration_is_not_deleted(self):
        e = self.register(); path = Path(e['manifest']); path.write_text('another owner')
        with self.assertRaisesRegex(ValueError,'modified'): self.unregister()
        self.assertEqual(path.read_text(),'another owner')
        self.assertTrue((self.home / reg.INVENTORY).exists())

    def test_inventory_cannot_redirect_cleanup(self):
        self.register(); path = self.home / reg.INVENTORY
        value = json.loads(path.read_text()); victim = self.user / 'victim'; victim.write_text('keep')
        value['registrations'][0]['manifest'] = str(victim); path.write_text(json.dumps(value))
        with self.assertRaisesRegex(ValueError,'unexpected'): self.unregister()
        self.assertEqual(victim.read_text(),'keep')

    def test_windows_exact_hkcu_views_and_unregistration(self):
        e = self.register(platform='win32')
        self.assertEqual(self.registry.values,{('chrome',32):e['manifest'],('chrome',64):e['manifest']})
        self.assertIn('Software\\Google\\Chrome\\NativeMessagingHosts\\',reg.registry_key('chrome'))
        self.unregister('win32')
        self.assertEqual(self.registry.values,{})
        self.assertFalse(Path(e['manifest']).exists())

    def test_shared_windows_home_cleans_both_browsers(self):
        a = self.register(platform='win32')
        b = self.register('firefox', reg.FIREFOX_ID, platform='win32')
        self.unregister('win32')
        self.assertEqual(self.registry.values, {})
        self.assertFalse(Path(a['manifest']).exists())
        self.assertFalse(Path(b['manifest']).exists())

    def test_windows_registration_works_when_both_views_share_a_key(self):
        class SharedRegistry(FakeRegistry):
            def read(self, browser, view):
                return super().read(browser, 32)
            def write(self, browser, view, value):
                super().write(browser, 32, value)
        self.registry = SharedRegistry()
        entry = self.register(platform='win32')
        self.assertEqual(self.registry.read('chrome', 64), entry['manifest'])
        self.unregister('win32')
        self.assertEqual(self.registry.values, {})

    def test_changed_windows_maintenance_script_is_preserved_without_launch(self):
        worker = self.home / 'app/maintenance.ps1'
        worker.write_text('release fixture')
        self.register(platform='win32', record=True)
        worker.write_text('user edit')
        with patch.object(reg.Path, 'home', return_value=self.user), patch.object(reg.sys, 'platform', 'win32'), \
                patch.object(reg.subprocess, 'Popen') as process:
            with self.assertRaisesRegex(ValueError, 'changed'):
                reg.schedule_windows(self.home, 'update')
            process.assert_not_called()
        self.assertEqual(worker.read_text(), 'user edit')

    def test_registration_retry_recovers_empty_windows_key_only_for_its_own_transaction(self):
        entry = self.register(platform='win32')
        self.registry.values[('chrome', 32)] = reg.EMPTY_REGISTRY_KEY
        with self.assertRaisesRegex(ValueError, 'different native host'):
            self.register(platform='win32')
        value = reg.inventory(self.home, self.user, 'win32')
        value.update(pending_transaction='stage-2', pending_browser='chrome')
        reg.atomic_write(self.home / reg.INVENTORY, reg.encoded(value))
        reg.register(self.home, 'chrome', ID, platform='win32', user_home=self.user,
                     registry=self.registry, transaction='stage-2')
        self.assertEqual(self.registry.values[('chrome', 32)], entry['manifest'])

    def test_failed_windows_registration_rolls_back(self):
        self.registry.fail = ('chrome',64)
        with self.assertRaises(OSError): self.register(platform='win32')
        self.assertEqual(self.registry.values,{})
        self.assertFalse(reg.manifest_path(self.home,self.user,'chrome','win32').exists())
        self.assertFalse((self.home / reg.INVENTORY).exists())

    def test_foreign_registry_owner_preserved(self):
        self.registry.values[('chrome',32)] = 'C:\\foreign.json'
        with self.assertRaisesRegex(ValueError,'different'): self.register(platform='win32')
        self.assertEqual(self.registry.values[('chrome',32)],'C:\\foreign.json')

    def test_failed_windows_unregistration_restores_owned_keys(self):
        entry=self.register(platform='win32')
        before=dict(self.registry.values)
        self.registry.fail=('chrome',64)
        with self.assertRaises(OSError): self.unregister('win32')
        self.assertEqual(self.registry.values,before)
        self.assertTrue(Path(entry['manifest']).exists())

    def test_readonly_inventory_owner_mismatch(self):
        self.register(); marker=self.home/reg.OWNER
        d=json.loads(marker.read_text());d['home']=str(self.user);marker.write_text(json.dumps(d))
        with self.assertRaisesRegex(ValueError,'ownership'): self.unregister()

    def test_missing_inventory_preserves_home_and_registration(self):
        entry = self.register(platform=sys.platform)
        manifest = Path(entry['manifest'])
        before = manifest.read_bytes()
        (self.home / reg.INVENTORY).unlink()
        with patch.object(reg.Path, 'home', return_value=self.user):
            for operation in (reg.unregister, reg.update, reg.uninstall):
                with self.subTest(operation=operation.__name__):
                    with self.assertRaisesRegex(ValueError, 'inventory is missing'):
                        operation(self.home)
                    self.assertEqual(manifest.read_bytes(), before)
                    self.assertTrue((self.home / reg.OWNER).is_file())
                    self.assertTrue((self.home / 'app/native_host.py').is_file())

    @unittest.skipIf(os.name == 'nt', 'Windows stages Python with bytecode disabled')
    def test_python_receipt_covers_first_virtual_environment_start(self):
        # A local archive skips the signature verifier and its virtual environment.
        # Model the first .pth load after the private Python tree is inventoried.
        tree, packages, receipt = (self.user / name for name in ('python', 'packages', 'files.json'))
        tree.mkdir()
        packages.mkdir()
        (packages / '_virtualenv.pth').write_text('# fixture\n')
        python = [sys.executable, '-I', '-S', '-X', f'pycache_prefix={tree}']
        subprocess.run([*python, SOURCE, 'stage-files', '--home', self.home, '--tree', 'python', tree,
                        '--output', receipt], check=True, capture_output=True)
        files = reg.read_stage(self.home, receipt)
        subprocess.run([*python, '-c', 'import site, sys; site.addsitedir(sys.argv[1])', packages], check=True)
        self.assertEqual([p.name for p in tree.rglob('*.pyc')
                          if p.relative_to(self.user).as_posix() not in files], [])

    def test_prepared_receipt_does_not_claim_files_added_after_staging(self):
        stage = self.user / 'staged'
        stage.mkdir()
        (stage / 'program.py').write_text('verified bytes')
        staged = reg.staged_payload(self.home, [('app', stage)], [])
        staged.update({'extension':'dir', 'venv':'dir', 'VERSION':'1' * 64,
                       'app/native_host.py':'2' * 64})
        path = self.user / 'prepared.json'
        path.write_bytes(reg.encoded(reg.file_receipt(self.home, staged)))
        (self.home / 'app/notes.txt').write_text('added after publication')
        files = reg.installed_files(self.home, False, False, path)
        self.assertEqual(files['app/program.py'], reg.file_signature(stage / 'program.py'))
        self.assertNotIn('app/notes.txt', files)

    def test_windows_worker_receives_a_fixed_update_plan_without_spawning(self):
        self.register(platform='win32', language='zh_CN')
        installer = self.home / 'app/install.ps1'
        installer.write_text('# inert audit fixture')
        with patch.object(reg.Path, 'home', return_value=self.user), patch.object(reg.sys, 'platform', 'win32'), \
                patch.object(reg, 'maintenance_lock') as lock, patch.object(reg.subprocess, 'run') as run:
            lock.return_value.__enter__.return_value = None
            plan = reg.update(self.home, worker=True)
        self.assertEqual(plan, {'status':'prepared', 'installer':str(installer), 'browser':'chrome',
                               'extension_id':ID, 'language':'zh_CN'})
        run.assert_not_called()

    def test_windows_update_hands_the_pinned_release_to_the_worker(self):
        self.register(platform='win32')
        (self.home / 'app/maintenance.ps1').write_text('# inert audit fixture')
        with patch.object(reg.Path, 'home', return_value=self.user), patch.object(reg.sys, 'platform', 'win32'), \
                patch.dict(os.environ, {'SystemRoot': str(self.user)}), patch.object(reg, 'subprocess') as process, \
                patch.object(reg.tempfile, 'mkdtemp') as make_temp:
            reg.update(self.home, release='0.6.1')
            reg.update(self.home)
        make_temp.assert_not_called()
        pinned, latest = [call.args[0] for call in process.Popen.call_args_list]
        self.assertEqual(pinned[pinned.index('-File') + 1], str(self.home / 'app/maintenance.ps1'))
        self.assertEqual(pinned[pinned.index('-Release') + 1], '0.6.1')
        self.assertNotIn('-Release', latest)

    @unittest.skipIf(os.name == 'nt', 'Windows uses the detached maintenance worker')
    def test_update_refuses_new_and_edited_files_before_replacement(self):
        self.register(platform=sys.platform, record=True)
        reg.check_update(self.home)
        new = self.home / 'app/notes'
        new.write_text('personal notes')
        with self.assertRaisesRegex(ValueError, 'notes'):
            reg.check_update(self.home)
        self.assertEqual(new.read_text(), 'personal notes')
        new.unlink()
        edited = self.home / 'app/native_host.py'
        edited.write_text('local edits')
        with self.assertRaisesRegex(ValueError, 'native_host'):
            reg.check_update(self.home)
        self.assertEqual(edited.read_text(), 'local edits')

    def test_update_preserves_legacy_files_without_a_receipt(self):
        previous = self.home / 'app.old'
        previous.mkdir()
        (previous / 'notes.txt').write_text('notes from the older install')
        backups = self.user / 'backups'
        backups.mkdir()
        (backups / 'version.backup').write_text('previous contents')
        (self.home / 'VERSION').write_text('new version')
        reg.finish_update(self.home, backups)
        kept, = self.home.glob('.preserved-*')
        self.assertEqual((kept / 'app/notes.txt').read_text(), 'notes from the older install')
        self.assertEqual((kept / 'VERSION').read_text(), 'previous contents')
        self.assertEqual((self.home / 'VERSION').read_text(), 'new version')

    def test_windows_uninstall_schedules_the_installed_worker(self):
        worker = self.home / 'app/maintenance.ps1'
        worker.write_text('# inert maintenance fixture')
        self.register(platform='win32', record=True)
        with patch.object(reg.Path, 'home', return_value=self.user), patch.object(reg.sys, 'platform', 'win32'), \
                patch.dict(os.environ, {'SystemRoot': str(self.user)}), patch.object(reg, 'subprocess') as process:
            self.assertEqual(reg.uninstall(self.home)['status'], 'scheduled')
        process.Popen.assert_called_once()
        args = process.Popen.call_args.args[0]
        self.assertEqual(args[args.index('-Operation') + 1], 'uninstall')
        self.assertEqual(args[args.index('-File') + 1], str(worker))
        self.assertEqual(args[args.index('-ComponentHome') + 1], str(self.home))
        self.assertTrue((self.home / reg.OWNER).is_file())

    @unittest.skipIf(os.name == 'nt', 'Windows removal runs in the worker exercised by windows-uninstall.ps1')
    def test_uninstall_removes_only_empty_runtime_caches(self):
        self.register(platform=sys.platform, record=True)
        empty = self.home / 'hf/transformers'
        empty.mkdir(parents=True)
        personal = self.home / 'hf/assets/notes.txt'
        personal.parent.mkdir()
        personal.write_text('keep')
        with patch.object(reg.Path, 'home', return_value=self.user): reg.uninstall(self.home)
        self.assertFalse(empty.exists())
        self.assertEqual(personal.read_text(), 'keep')

    @unittest.skipIf(os.name == 'nt', 'Windows removal runs in the worker exercised by windows-uninstall.ps1')
    def test_posix_uninstall_removes_only_owned_home_and_manifest(self):
        self.register(platform=sys.platform, record=True)
        victim = self.user / 'keep'
        victim.write_text('keep')
        mine = self.home / 'app/notes.txt'
        mine.write_text('notes')
        edited = self.home / 'app/native_host.py'
        edited.write_text('local edits')
        marker = self.home / '.anagram-home'
        marker.write_text('personal contents')
        with patch.object(reg.Path, 'home', return_value=self.user): reg.uninstall(self.home)
        self.assertEqual(victim.read_text(), 'keep')
        self.assertEqual(mine.read_text(), 'notes')
        self.assertEqual(edited.read_text(), 'local edits')
        self.assertEqual(marker.read_text(), 'personal contents')
        self.assertFalse((self.home / 'bin/anagram-native').exists())
        self.assertFalse((self.home / reg.OWNER).exists())

    @unittest.skipIf(os.name == 'nt', 'unprivileged Windows symlinks vary by policy')
    def test_uninstall_never_follows_nested_file_or_directory_links(self):
        self.register(platform=sys.platform)
        outside=self.user/'outside';outside.mkdir();(outside/'keep').write_text('keep')
        (self.home/'nested').symlink_to(outside,target_is_directory=True)
        with patch.object(reg.Path,'home',return_value=self.user): reg.uninstall(self.home)
        self.assertEqual((outside/'keep').read_text(),'keep')


@unittest.skipIf(os.name != "posix", "POSIX inherited flock chain; Windows uses the fixed job worker")
class MaintenanceLockTests(unittest.TestCase):
    register = RegistrationTests.register

    def setUp(self):
        RegistrationTests.setUp(self)
        sys.path.insert(0, str(SOURCE.parents[1] / "anagramd"))
        from native_component import HomeLock, ComponentError
        self.HomeLock, self.ComponentError = HomeLock, ComponentError
        self.register(platform=sys.platform)

    def test_inherited_descriptor_is_validated_and_never_unlocked_by_helper(self):
        lock = self.HomeLock(self.home)
        try:
            fd = lock.maintenance_fd()
            with reg.maintenance_lock(self.home, fd) as borrowed:
                self.assertEqual(borrowed, fd)
            with self.assertRaises(self.ComponentError): self.HomeLock(self.home)
            other = os.open(self.home / "other", os.O_RDWR | os.O_CREAT, 0o600)
            try:
                with self.assertRaisesRegex(ValueError, "not the owned"):
                    with reg.maintenance_lock(self.home, other): pass
            finally: os.close(other)
        finally: lock.close()
        self.HomeLock(self.home).close()

    def test_uninstall_revokes_startup_marker_before_tree_deletion(self):
        original = reg.prune_files
        def checked(*args):
            self.assertFalse((self.home / reg.OWNER).exists())
            with self.assertRaises(self.ComponentError): self.HomeLock(self.home)
            return original(*args)
        with patch.object(reg.Path, "home", return_value=self.user), patch.object(reg, "prune_files", side_effect=checked):
            reg.uninstall(self.home)
        self.assertFalse((self.home / reg.OWNER).exists())

    def test_interrupted_uninstall_is_finished_by_the_terminal_command(self):
        command = self.home / 'bin/anagram'
        shutil.copyfile(SOURCE.parent / 'anagram', command); command.chmod(0o700)
        shutil.copyfile(SOURCE, self.home / 'app/native_registration.py')
        (self.home / 'venv/bin').mkdir(parents=True)
        (self.home / 'venv/bin/python').symlink_to(sys.executable)
        self.register(platform=sys.platform, record=True)
        (self.home / 'app/notes').write_bytes(b'keep')
        manifest = reg.manifest_path(self.home, self.user, 'chrome', sys.platform)
        original = reg.same_file
        def closed_terminal(path, signature):
            if path == command: raise KeyboardInterrupt
            return original(path, signature)
        with patch.object(reg.Path, 'home', return_value=self.user), patch.object(reg, 'same_file', side_effect=closed_terminal):
            with self.assertRaises(KeyboardInterrupt): reg.uninstall(self.home)
        self.assertFalse(manifest.exists())
        self.assertFalse((self.home / reg.OWNER).exists())
        with self.assertRaises(self.ComponentError): self.HomeLock(self.home)
        env = {k: v for k, v in os.environ.items() if k != 'ANAGRAM_HOME'}
        run = subprocess.run([str(command), 'uninstall', '-y'], env={**env, 'HOME': str(self.user)},
                             stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual((self.home/'app/notes').read_bytes(), b'keep')
        self.assertFalse((self.home/reg.OWNER).exists())

    def test_shell_retains_child_acquired_flock_after_python_exits(self):
        # The direct installer can use the existing private Python to flock an FD
        # opened by its parent shell. The lock must outlive that short-lived Python.
        acquire = """
import fcntl, os, pathlib, stat, sys
actual = os.fstat(9)
expected = (pathlib.Path(sys.argv[1]) / '.native-host.lock').lstat()
assert stat.S_ISREG(actual.st_mode) and stat.S_ISREG(expected.st_mode)
assert (actual.st_dev, actual.st_ino) == (expected.st_dev, expected.st_ino)
fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
"""
        script = 'set -eu\nexec 9<>"$1/.native-host.lock"\n"$2" -I -c "$3" "$1"\nprintf "locked\\n"\nread -r release\n'
        process = subprocess.Popen(['/bin/sh', '-c', script, 'installer-lock-test', str(self.home), sys.executable, acquire],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            self.assertEqual(process.stdout.readline(), 'locked\n')
            with self.assertRaises(self.ComponentError): self.HomeLock(self.home)
            process.communicate('release\n', timeout=3)
            self.assertEqual(process.returncode, 0)
            self.HomeLock(self.home).close()
        finally:
            if process.poll() is None: process.kill()
            process.communicate(timeout=3)

    def test_update_passes_only_verified_descriptor_to_installer(self):
        lock = self.HomeLock(self.home)
        try:
            fd = lock.maintenance_fd()
            with patch.object(reg.Path, 'home', return_value=self.user), patch.object(reg, 'run_to_end') as run:
                reg.update(self.home, lock_fd=fd)
            kwargs = run.call_args.kwargs
            self.assertEqual(kwargs['env']['ANAGRAM_MAINTENANCE_FD'], str(fd))
            self.assertEqual(kwargs['pass_fds'], (fd,))
            with self.assertRaises(self.ComponentError): self.HomeLock(self.home)
        finally:
            lock.close()

    def test_update_pins_only_a_strict_release_version(self):
        lock = self.HomeLock(self.home)
        try:
            fd = lock.maintenance_fd()
            with patch.object(reg.Path, 'home', return_value=self.user), patch.object(reg, 'run_to_end') as run, \
                    patch.dict(os.environ, {'ANAGRAM_RELEASE_URL': 'https://example.com/elsewhere'}):
                reg.update(self.home, lock_fd=fd)
                self.assertNotIn('ANAGRAM_RELEASE_URL', run.call_args.kwargs['env'])
                reg.update(self.home, lock_fd=fd, release='0.6.1')
                self.assertEqual(run.call_args.kwargs['env']['ANAGRAM_RELEASE_URL'],
                                 'https://github.com/CoderBak/anagram-plugin/releases/download/v0.6.1')
                run.reset_mock()
                for release in ('v0.6.1', '0.6', '0.6.1-rc.1', '01.6.1', '0.6.1\n', '\u0660.\u0666.\u0661', '0.6.1/../x', 6):
                    with self.subTest(release=release), self.assertRaisesRegex(ValueError, 'MAJOR.MINOR.PATCH'):
                        reg.update(self.home, lock_fd=fd, release=release)
                run.assert_not_called()
        finally:
            lock.close()

    def test_ctrl_c_during_terminal_update_waits_for_the_installer_rollback(self):
        # Ctrl-C reaches every process of `anagram update`: the command, its Python, the
        # helper and the installer. The installer rolls back (here for a second); the
        # Python processes above it must wait for that, not kill it.
        app = self.home / 'app'
        for name in ('native_component.py', 'download_modelkit.py', 'runtime_controller.py', 'safe_files.py', 'contract.json'):
            shutil.copyfile(SOURCE.parents[1] / 'anagramd' / name, app / name)
        shutil.copyfile(SOURCE, app / 'native_registration.py')
        (app / 'install.sh').write_text('trap \'sleep 1; : > "$ANAGRAM_HOME/rolled-back"; exit 130\' INT\n'
                                        ': > "$ANAGRAM_HOME/installing"\nwhile :; do sleep 0.05; done\n')
        command = self.home / 'bin/anagram'
        shutil.copyfile(SOURCE.parent / 'anagram', command); command.chmod(0o700)
        (self.home / 'venv/bin').mkdir(parents=True)
        (self.home / 'venv/bin/python').write_text('#!/bin/sh\nexec ' + shlex.quote(sys.executable) + ' "$@"\n')
        (self.home / 'venv/bin/python').chmod(0o700)
        env = {k: v for k, v in os.environ.items() if k not in ('ANAGRAM_HOME', 'ANAGRAM_MAINTENANCE_FD')}
        process = subprocess.Popen([str(command), 'update'], env={**env, 'HOME': str(self.user)}, start_new_session=True,
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            deadline = time.monotonic() + 10
            while not (self.home / 'installing').exists():
                self.assertIsNone(process.poll()); self.assertLess(time.monotonic(), deadline); time.sleep(.01)
            os.killpg(process.pid, signal.SIGINT)
            self.assertNotEqual(process.wait(timeout=10), 0)
            self.assertTrue((self.home / 'rolled-back').exists(), 'the installer was killed during its rollback')
            self.HomeLock(self.home).close()
        finally:
            try: os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError: pass
            process.wait(timeout=2)

    def test_installer_grandchild_keeps_lock_after_owner_and_helper_are_killed(self):
        # Exercise real Python -> helper -> /bin/sh -> fake installer, with no
        # network, browser registrations outside this temporary user, or models.
        child = """
import os, pathlib, sys, time
home=pathlib.Path(sys.argv[1])
(home/"installer.pid").write_text(str(os.getpid()))
deadline=time.monotonic()+10
while not (home/"finish").exists():
    if time.monotonic()>deadline: raise SystemExit(2)
    time.sleep(.01)
(home/"installer-finished").write_text("done")
"""
        (self.home / "app/install.sh").write_text("#!/bin/sh\nexec " + shlex.quote(sys.executable) + " -c " + shlex.quote(child) + ' "$ANAGRAM_HOME"\n')
        owner = """
import pathlib, subprocess, sys, time
sys.path.insert(0, sys.argv[1])
from native_component import HomeLock
home=pathlib.Path(sys.argv[2]); lock=HomeLock(home); fd=lock.maintenance_fd()
helper=subprocess.Popen([sys.executable,"-I",sys.argv[3],"update","--lock-fd",str(fd),"--home",str(home)],pass_fds=(fd,),stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
(home/"helper.pid").write_text(str(helper.pid))
time.sleep(15)
"""
        process = subprocess.Popen([sys.executable, "-c", owner, str(SOURCE.parents[1] / "anagramd"), str(self.home), str(SOURCE)],
                                   env={**os.environ,"HOME":str(self.user)}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        descendants = []
        try:
            deadline = time.monotonic() + 5
            while not (self.home / "installer.pid").exists() and time.monotonic() < deadline:
                self.assertIsNone(process.poll()); time.sleep(.01)
            self.assertTrue((self.home / "installer.pid").exists())
            helper = int((self.home / "helper.pid").read_text())
            installer = int((self.home / "installer.pid").read_text())
            descendants = [helper, installer]
            process.kill(); process.wait(timeout=2)
            with self.assertRaises(self.ComponentError): self.HomeLock(self.home)
            os.kill(helper, signal.SIGKILL)
            with self.assertRaises(self.ComponentError): self.HomeLock(self.home)
            (self.home / "finish").write_text("finish")
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                try:
                    lock = self.HomeLock(self.home)
                    lock.close()
                    break
                except self.ComponentError: time.sleep(.01)
            else: self.fail("lock remained held after the installer finished")
            self.assertTrue((self.home / "installer-finished").exists())
        finally:
            if process.poll() is None: process.kill()
            process.wait(timeout=2)
            for pid in descendants:
                try: os.kill(pid, signal.SIGTERM)
                except ProcessLookupError: pass


if __name__ == '__main__': unittest.main()
