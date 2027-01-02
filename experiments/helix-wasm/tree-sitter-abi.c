#include <stdbool.h>
#include <stdint.h>

typedef struct TSQueryCursor TSQueryCursor;
extern bool helix_ts_query_cursor_set_byte_range(TSQueryCursor *, uint32_t, uint32_t);

// tree-house-bindings 0.2.1 declares this result as void. The native build
// discards it; the WASM linker requires the declarations to match exactly.
void ts_query_cursor_set_byte_range(TSQueryCursor *cursor, uint32_t start, uint32_t end) {
    (void)helix_ts_query_cursor_set_byte_range(cursor, start, end);
}
