import pytest

from growinghome.agent.llm import LLMError, extract_json


def test_extract_plain_and_fenced():
    assert extract_json('{"a": 1}') == {"a": 1}
    assert extract_json('好的：\n```json\n{"a": {"b": "x}"}}\n```\n以上') == {"a": {"b": "x}"}}
    assert extract_json('前缀 {"reply": "含有 } 括号", "n": 2} 后缀') == {"reply": "含有 } 括号", "n": 2}


def test_extract_fails_cleanly():
    with pytest.raises(LLMError):
        extract_json("no json here")
