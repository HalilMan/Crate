mod artwork;
mod browse;
mod maintenance;
mod stream;
mod tracks;

pub use artwork::{artwork_album, artwork_artist, fix_album_cover};
pub use browse::{
    add_album_pair, follow_catalog_artist, get_album_detail, get_album_pairs, get_artist_detail,
    get_library_shelves, get_stats, list_albums, list_artists, patch_album, patch_artist,
    remove_album_pair, trigger_scan,
};
#[cfg(test)]
pub use browse::{query_library_albums, query_library_artists};
pub use maintenance::{
    batch_edit_tags, batch_trash_library, get_duplicates, resolve_library_duplicates,
    reveal_in_explorer, start_duplicates_scan, undo_library_action,
};
pub(crate) use stream::stream_file_body;
pub use stream::stream_local_track;
pub use tracks::{list_tracks_page, search_local_tracks};
