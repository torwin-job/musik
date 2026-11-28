# musik-plugin-sdk

Python helper for [musik plugin protocol v1](../README.md).

The package imports as `musik_plugin` and depends only on the standard library.
Install it from a plugin project with:

```bash
pip install -e /path/to/musik/sdk/plugin/v1/python
```

```python
from musik_plugin import Plugin, main


class ExamplePlugin(Plugin):
    id = "example"
    capabilities = ("library.import_url", "library.search")

    def import_url(self, request, session):
        audio = session.publish_bytes("track.mp3", fetch(request.url))
        cover = session.publish_cover("cover.jpg", fetch_cover())
        session.add_track(path=audio, title="Example Track", artist="Example Artist", album="Example Album", lyrics="line one", cover=cover)
        session.add_album(title="Example Album", artist="Example Artist", cover=cover)
        return [audio]

    def search(self, request, session):
        return [{"title": "Example Track", "url": "https://example.invalid/track", "duration": 90}]


if __name__ == "__main__":
    main(ExamplePlugin())
```

The executable is invoked as `example-plugin describe` or `example-plugin run`.
`run` chooses `import_url`, `search`, or `auth` from the request `action`.
A plugin lists only the actions it implements. `auth` stores credentials
itself; see the protocol README.
