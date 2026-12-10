<script setup>
defineProps({ rows: { type: Array, required: true }, title: { type: String, default: '工程与采样设置对照' } })
</script>

<template>
  <section v-if="rows.length" class="grid gap-2 text-sm">
    <strong>{{ title }}</strong>
    <p class="text-xs text-muted-foreground">
      波特率在匹配成功后采用识别值；其他参数为采样设置，并非自动测得。未知值和配置冲突需人工核对。
    </p>
    <div class="overflow-x-auto">
      <table class="w-full min-w-80 text-left">
        <caption class="sr-only">
          {{ title }}
        </caption>
        <thead>
          <tr>
            <th scope="col" class="p-1">
              参数
            </th><th scope="col" class="p-1">
              工程
            </th><th scope="col" class="p-1">
              检测配置
            </th><th scope="col" class="p-1">
              对照
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.key" class="border-t align-top">
            <th scope="row" class="p-1 font-normal">
              {{ row.label }}
            </th>
            <td class="p-1">
              {{ row.expected ?? '未知' }}
            </td>
            <td class="p-1">
              {{ row.current }}
            </td>
            <td class="p-1" :class="{ 'text-destructive': row.status === '不同' || row.status === '配置冲突' }">
              {{ row.status }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <details class="text-xs text-muted-foreground">
      <summary class="cursor-pointer">
        查看参数来源与计算依据
      </summary>
      <p v-for="row in rows" :key="row.key" class="mt-1 break-all">
        {{ row.label }}：{{ row.evidence }} {{ row.note }}
      </p>
    </details>
  </section>
</template>
