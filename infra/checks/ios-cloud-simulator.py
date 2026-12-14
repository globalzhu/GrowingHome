"""Exercise the update workflow without Xcode, a simulator or a network."""
import runpy
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


SCRIPT = Path(__file__).resolve().parents[1] / "ios-cloud-simulator"
UDID = "12345678-1234-4123-8123-123456789ABC"
TREE = "a" * 40
FINGERPRINT = "b" * 64
BUILD = Path("/fixture/build/GrowingHome.app")
INSTALLED = Path("/fixture/installed/GrowingHome.app")
DATA = Path("/fixture/data")


class SimulatorSync(unittest.TestCase):
    def setUp(self):
        guard = patch("subprocess.Popen", side_effect=AssertionError("Unexpected subprocess"))
        guard.start()
        self.addCleanup(guard.stop)
        self.sync = runpy.run_path(str(SCRIPT))["sync"]
        self.state = dict(udid=UDID, branch="main", tree="c" * 40, fingerprint="d" * 64)
        self.sources = Mock(return_value=TREE)
        self.build = Mock(return_value=BUILD)
        self.boot = Mock()
        self.simctl = Mock(return_value="")
        self.save = Mock()
        self.identity = Mock(side_effect=self.fingerprint)
        self.container = Mock(side_effect=self.location)
        deps = patch.dict(self.sync.__globals__, branch=Mock(return_value="main"),
                          current_tree=self.sources, build=self.build, boot=self.boot,
                          simctl=self.simctl, identity=self.identity,
                          container=self.container, save=self.save)
        deps.start()
        self.addCleanup(deps.stop)

    def location(self, udid, kind):
        self.assertEqual(udid, UDID)
        return {"app": INSTALLED, "data": DATA}[kind]

    def fingerprint(self, app):
        self.assertIn(app, (BUILD, INSTALLED))
        if app == INSTALLED and not self.simctl.called:
            return self.state["fingerprint"]
        return FINGERPRINT

    def test_install_only_selected_app_and_record_verified_update(self):
        expected = dict(self.state, tree=TREE, fingerprint=FINGERPRINT)
        self.sync(self.state, hook=True)
        self.build.assert_called_once_with(TREE)
        self.boot.assert_called_once_with(UDID)
        self.simctl.assert_called_once_with("install", UDID, str(BUILD))
        self.identity.assert_any_call(BUILD)
        self.identity.assert_any_call(INSTALLED)
        self.save.assert_called_once_with(expected)

    def test_hook_ignores_other_branches_and_unrelated_changes(self):
        for change in (dict(branch="other"), dict(tree=TREE)):
            with self.subTest(change=change):
                self.sync(dict(self.state, **change), hook=True)
                for action in (self.build, self.boot, self.simctl, self.container, self.save):
                    action.assert_not_called()

    def test_reject_invalid_build_before_install(self):
        def inspect(app):
            if app == BUILD:
                raise RuntimeError("Invalid bundle identity")
            return self.fingerprint(app)

        self.identity.side_effect = inspect
        with self.assertRaises(RuntimeError):
            self.sync(self.state)
        self.simctl.assert_not_called()
        self.save.assert_not_called()

    def test_stale_installed_fingerprint_is_not_success(self):
        self.identity.side_effect = lambda app: FINGERPRINT if app == BUILD else "d" * 64
        with self.assertRaises(RuntimeError):
            self.sync(self.state)
        self.simctl.assert_called_once_with("install", UDID, str(BUILD))
        self.save.assert_not_called()

    def test_failed_install_can_retry_same_tree(self):
        self.simctl.side_effect = RuntimeError("Install failed")
        with self.assertRaises(RuntimeError):
            self.sync(self.state, hook=True)
        self.save.assert_not_called()
        self.simctl.reset_mock(side_effect=True)
        self.sync(self.state, hook=True)
        self.simctl.assert_called_once_with("install", UDID, str(BUILD))
        self.save.assert_called_once()

    def test_changed_tree_during_build_skips_stale_package(self):
        def change_sources(tree):
            self.sources.return_value = "e" * 40
            return BUILD

        self.build.side_effect = change_sources
        try:
            self.sync(self.state, hook=True)
        except RuntimeError:
            pass
        self.build.assert_called_once_with(TREE)
        self.simctl.assert_not_called()
        self.save.assert_not_called()

    def test_changed_data_container_is_not_success(self):
        def moved(udid, kind):
            if kind == "data" and self.simctl.called:
                return Path("/fixture/replaced")
            return self.location(udid, kind)

        self.container.side_effect = moved
        with self.assertRaises(RuntimeError):
            self.sync(self.state)
        self.simctl.assert_called_once_with("install", UDID, str(BUILD))
        self.save.assert_not_called()


if __name__ == "__main__":
    unittest.main()
