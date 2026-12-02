# Third-party notices

Boop adapts source from [Reacticx](https://reacticx.com/docs/license) and [Kinetik UI](https://kinetik-ui.dev/components/count-badge).

    MIT License

    Copyright (c) 2026 rit3zh (Reacticx)
    Copyright (c) 2026 Nurullah Turgut (Kinetik UI)

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

## librqbit

Boop's optional Torrents feature uses modified [rqbit 9.1.0](https://github.com/ikatson/rqbit), copyright 2021 Igor Katson. See the [Apache License 2.0](extensions/torrents/rust/LICENSE.librqbit).

## Boop Social

The [Boop Social SDK](packages/boop-social) is [Apache-2.0](packages/boop-social/LICENSE). Its native dependencies include [NostrDB](https://github.com/orielhaim/nostrdb-rs/tree/edb2835eb6f2ab3a609000007b730f4cbfee7983) and [UniFFI](https://github.com/mozilla/uniffi-rs) under MPL-2.0. NostrDB's pinned crate manifest declares GPL-3.0-or-later and the repository includes an MIT license. Treat binaries linked against that revision as GPL-covered pending upstream clarification. See [SDK redistribution](packages/boop-social/docs.md#redistribution) for corresponding-source and notice requirements.
