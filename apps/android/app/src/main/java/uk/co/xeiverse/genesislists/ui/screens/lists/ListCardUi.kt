package uk.co.xeiverse.genesislists.ui.screens.lists

import uk.co.xeiverse.genesislists.data.api.ListDto
import uk.co.xeiverse.genesislists.data.api.ListItemPreviewDto

/** Pure helpers for the list cards on ListsHomeScreen. */
object ListCardUi {
    data class Preview(
        val items: List<ListItemPreviewDto>,
        val moreCount: Int,
        val tickedCount: Int,
    )

    /**
     * Servers up to 0.5.0 put ticked items in `previewItems` and send no
     * `checkedItemCount`. Those items are left out here, so they never look
     * unticked, and are counted in [Preview.moreCount] because the server does
     * not say how many are ticked.
     */
    fun preview(list: ListDto): Preview {
        val items = list.previewItems.filterNot { it.checked }.take(8)
        return Preview(
            items = items,
            moreCount = (list.itemCount - list.checkedItemCount - items.size).coerceAtLeast(0),
            tickedCount = list.checkedItemCount,
        )
    }
}
